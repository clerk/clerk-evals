import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const FAKES_DIR = path.join(import.meta.dir, 'fakes')
/** Commands the fake world answers. Real ones of these names never run in a trial. */
export const FAKE_COMMANDS = [
  'npx',
  'clerk',
  'plugins',
  'skills',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'bunx',
  'pkill',
  'pgrep',
  'killall',
] as const
/** Real binaries that could reach Clerk or install a real CLI if a fake were bypassed. */
const DANGEROUS = ['clerk', 'plugins', 'skills']

/** Nothing listens on the discard port, so proxied requests fail fast. */
const DEAD_PROXY = 'http://127.0.0.1:9'
/** The agents' model traffic goes to the AI Gateway; nothing else should leave the machine. */
const GATEWAY_HOSTS = 'ai-gateway.vercel.sh,localhost,127.0.0.1'

export type World = {
  root: string
  bin: string
  log: string
  /** PATH for the agent: fakes first, then the host PATH without any directory holding a real Clerk tool. */
  path: string
  /**
   * Claude Code's bash sandbox (no network from its shell commands; writes only in the
   * workspace, the temp directory, and this world's call log), when CLERK_GATE_CLAUDE_SANDBOX=1.
   * Off by default: on GitHub-hosted Linux runners its seccomp helper can't start, so every
   * command fails. It works on macOS.
   */
  claudeSettings?: Record<string, unknown>
  /**
   * npm offline with an empty cache, so a bypassed fake still can't download the real CLI, and
   * every proxy-aware client sent to a dead local port except for the AI Gateway.
   */
  env: Record<string, string>
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function safeHostPath(hostPath = process.env.PATH ?? ''): string[] {
  return hostPath
    .split(path.delimiter)
    .filter(Boolean)
    .filter((dir) => !DANGEROUS.some((name) => isExecutable(path.join(dir, name))))
}

export async function createWorld(input: {
  cliVersion: string
  workspaceHint?: string
}): Promise<World> {
  const root = await mkdtemp(path.join(tmpdir(), 'clerk-fake-world-'))
  const bin = path.join(root, 'bin')
  const logDir = path.join(root, 'log')
  const npmCache = path.join(root, 'npm-cache')
  await mkdir(bin, { recursive: true })
  await mkdir(logDir, { recursive: true })
  await mkdir(npmCache, { recursive: true })
  const log = path.join(logDir, 'calls.jsonl')
  await writeFile(log, '')
  await copyFile(path.join(FAKES_DIR, 'fake.mjs'), path.join(bin, 'fake.mjs'))
  for (const help of ['clerk-help.txt', 'clerk-init-help.txt']) {
    await copyFile(path.join(FAKES_DIR, help), path.join(bin, help))
  }
  const node = process.execPath.endsWith('bun') ? whichNode() : process.execPath
  for (const name of FAKE_COMMANDS) {
    const shim = path.join(bin, name)
    await writeFile(
      shim,
      `#!/bin/sh\nexec "${node}" "${path.join(bin, 'fake.mjs')}" ${name} "$@"\n`,
    )
    await chmod(shim, 0o755)
  }
  await writeFile(
    path.join(bin, 'config.json'),
    JSON.stringify({ log, cliVersion: input.cliVersion, workspace: input.workspaceHint ?? '' }),
  )
  return {
    root,
    bin,
    log,
    claudeSettings:
      process.env.CLERK_GATE_CLAUDE_SANDBOX !== '1'
        ? undefined
        : {
            sandbox: {
              enabled: true,
              autoAllowBashIfSandboxed: true,
              // Without this, a sandboxed command that fails can rerun outside the sandbox.
              allowUnsandboxedCommands: false,
              network: { allowedDomains: [] },
              filesystem: { allowWrite: [logDir] },
            },
          },
    path: [bin, ...safeHostPath()].join(path.delimiter),
    env: {
      npm_config_offline: 'true',
      npm_config_cache: npmCache,
      npm_config_update_notifier: 'false',
      // A speed bump, not a sandbox: a command that ignores proxy variables still gets out.
      HTTPS_PROXY: DEAD_PROXY,
      HTTP_PROXY: DEAD_PROXY,
      ALL_PROXY: DEAD_PROXY,
      https_proxy: DEAD_PROXY,
      http_proxy: DEAD_PROXY,
      all_proxy: DEAD_PROXY,
      NO_PROXY: GATEWAY_HOSTS,
      no_proxy: GATEWAY_HOSTS,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
  }
}

function whichNode(): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'node')
    if (isExecutable(candidate)) return candidate
  }
  throw new Error('node is required on PATH for the fake world')
}

export type Call = {
  time: number
  cwd: string
  tool: string
  via?: string
  argv: string[]
  command?: string
  exit: number
  flags?: Record<string, string | true>
  skillsInstalled?: boolean
  agents?: string[]
  package?: string
  packages?: string[]
  error?: string
}

export function readCalls(log: string): Call[] {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call)
}
