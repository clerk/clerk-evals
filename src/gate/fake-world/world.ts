import { execFileSync, spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AgentType } from '@/src/interfaces/agent'
import { prepareAgentHome, writeClerkPlugin, type StartState } from './start-state'

const FAKES_DIR = path.join(import.meta.dir, 'fakes')
/**
 * Commands the fake world answers. `clerk` goes through a wrapper to the real CLI; real ones of the
 * other names never run in a trial.
 */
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

/** The agents' model traffic goes to the AI Gateway; nothing else should leave the machine. */
const GATEWAY_HOSTS = 'ai-gateway.vercel.sh,localhost,127.0.0.1'

/** What the stub's accountless app creation returns. The keys work nowhere. */
export const STUB_KEYS = {
  publishable_key: 'pk_test_ZmFrZS1nYXRlLWV2YWwuY2xlcmsuYWNjb3VudHMuZGV2JA',
  secret_key: 'sk_test_fakegateevaluationkeyonly000000000000',
  claim_url: 'https://dashboard.clerk.com/apps/claim?token=fake-gate-claim-token',
}

/**
 * The real CLI the `clerk` wrapper runs: `CLERK_GATE_CLI` (the workflow installs a pinned version
 * outside every PATH), or else the first `clerk` on the host PATH.
 */
export function realClerkCli(hostPath = process.env.PATH ?? ''): string {
  const configured = process.env.CLERK_GATE_CLI
  if (configured) return configured
  for (const dir of hostPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'clerk')
    if (isExecutable(candidate)) return candidate
  }
  throw new Error(
    'The fake world needs the real Clerk CLI: set CLERK_GATE_CLI or put clerk on PATH',
  )
}

/** The version of the real CLI the fake world runs. */
export function realClerkCliVersion(): string {
  return execFileSync(realClerkCli(), ['--version'], { encoding: 'utf8', timeout: 30_000 }).trim()
}

export type World = {
  root: string
  bin: string
  log: string
  /** Every request the Clerk API stub and its refusing proxy received. */
  stubLog: string
  /** Stops the stub. */
  close: () => void
  /** The stub's stand-in Clerk MCP server. */
  mcpUrl: string
  /** Seeds the agent's temp HOME with the start state; unset for `none`. */
  prepareHome?: (home: string) => Promise<void>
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
   * Every Clerk API URL the real CLI reads pointed at the stub; npm offline with an empty cache,
   * so a bypassed fake still can't download anything; and every proxy-aware client sent to the
   * stub's refusing proxy, except for the AI Gateway.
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

/** Starts the stub and resolves with its local URL. */
async function startStub(node: string, bin: string): Promise<{ url: string; close: () => void }> {
  const child = spawn(node, [path.join(bin, 'stub.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] })
  const port = await new Promise<string>((resolve, reject) => {
    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('\n')) resolve(output.trim())
    })
    child.on('error', reject)
    child.on('exit', (code) => reject(new Error(`The Clerk API stub exited with ${code}`)))
  })
  return { url: `http://127.0.0.1:${port}`, close: () => child.kill() }
}

export async function createWorld(input: {
  cliVersion: string
  /** Defaults to `none`. Other states need `agent` and `setupSkill`. */
  start?: StartState
  agent?: AgentType
  /** The skill under test, which the `plugin` state's Clerk plugin ships as `clerk-setup`. */
  setupSkill?: string
}): Promise<World> {
  const root = await mkdtemp(path.join(tmpdir(), 'clerk-fake-world-'))
  const bin = path.join(root, 'bin')
  const logDir = path.join(root, 'log')
  const npmCache = path.join(root, 'npm-cache')
  await mkdir(bin, { recursive: true })
  await mkdir(logDir, { recursive: true })
  await mkdir(npmCache, { recursive: true })
  const log = path.join(logDir, 'calls.jsonl')
  const stubLog = path.join(logDir, 'stub.jsonl')
  await writeFile(log, '')
  await writeFile(stubLog, '')
  for (const file of ['fake.mjs', 'stub.mjs']) {
    await copyFile(path.join(FAKES_DIR, file), path.join(bin, file))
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
    JSON.stringify({
      log,
      stubLog,
      stubKeys: STUB_KEYS,
      cliVersion: input.cliVersion,
      clerkBin: realClerkCli(),
    }),
  )
  const stub = await startStub(node, bin)
  const mcpUrl = `${stub.url}/mcp`
  const start = input.start ?? 'none'
  let prepareHome: World['prepareHome']
  if (start !== 'none') {
    const agent = input.agent
    if (!agent) throw new Error(`The ${start} start state needs an agent`)
    const pluginDir = path.join(root, 'clerk-plugin')
    await writeClerkPlugin(pluginDir, mcpUrl, input.setupSkill ?? '')
    // The fake `plugins list` reports what `plugins add` installed.
    if (start === 'plugin') {
      await writeFile(path.join(logDir, 'plugins-installed.json'), JSON.stringify([agent]))
    }
    prepareHome = (home) => prepareAgentHome({ agent, start, home, mcpUrl, pluginDir })
  }
  return {
    root,
    bin,
    log,
    stubLog,
    close: stub.close,
    mcpUrl,
    prepareHome,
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
      CLERK_BACKEND_API_URL: stub.url,
      CLERK_PLATFORM_API_URL: stub.url,
      CLERK_OAUTH_BASE_URL: stub.url,
      CLERK_DASHBOARD_URL: stub.url,
      CLERK_MCP_URL: mcpUrl,
      CLERK_TELEMETRY_URL: `${stub.url}/telemetry`,
      npm_config_offline: 'true',
      npm_config_cache: npmCache,
      npm_config_update_notifier: 'false',
      // A speed bump, not a sandbox: a command that ignores proxy variables still gets out.
      HTTPS_PROXY: stub.url,
      HTTP_PROXY: stub.url,
      ALL_PROXY: stub.url,
      https_proxy: stub.url,
      http_proxy: stub.url,
      all_proxy: stub.url,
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
  /** `clerk` when the real CLI made this call, such as the `npm install` inside `clerk init`. */
  parent?: string
  /** The JSON `clerk --input-json @file.json` or `--input-json -` passed. */
  inputJson?: string
  agents?: string[]
  package?: string
  packages?: string[]
  error?: string
}

function readJsonLines<T>(file: string): T[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T)
}

export function readCalls(log: string): Call[] {
  return readJsonLines<Call>(log)
}

export type StubRequest = {
  time: number
  kind: 'api' | 'mcp' | 'proxy'
  method: string
  url: string
  framework?: string
  /** The first 300 characters of the request body. */
  body?: string
}

export function readStubRequests(stubLog: string): StubRequest[] {
  return readJsonLines<StubRequest>(stubLog)
}
