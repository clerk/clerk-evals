import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Fixture } from '@/src/experiments/nextjs-prompt-ab/experiment'
import type { RunnerResult } from '@/src/interfaces'
import type { AgentExecResult, AgentRunnerArgs, AgentType } from '@/src/interfaces/agent'
import { redact } from '../agent-runs/redact'
import { MODELS } from '../modes'
import { trialPrompt as buildTrialPrompt } from '../scenarios'
import { grade, type Decisions, type ProjectState } from './grade'
import type { StartState } from './start-state'
import { createWorld, readCalls, readStubRequests, STUB_KEYS, type Call } from './world'

const REPO_ROOT = path.resolve(import.meta.dir, '../../..')
const FIXTURES = path.join(REPO_ROOT, 'src/experiments/nextjs-prompt-ab/fixtures')

/** A trial stops at this cap if the agent hasn't finished; decisions come before it. */
export const TRIAL_TIMEOUT_MS = 300_000

export type TrialInput = {
  agent: AgentType
  fixture: Fixture
  skills: 'approved' | 'declined'
  prompt: string
  cliVersion: string
  /** What the agent has before the session starts. Defaults to `none`. */
  start?: StartState
  /** The skill file under test, which the `plugin` state's Clerk plugin ships as `clerk-setup`. */
  setupSkill?: string
  transcriptFile?: string
}

export type TrialResult = {
  status: 'completed' | 'error'
  decisions?: Decisions
  calls: Pick<Call, 'tool' | 'command' | 'argv' | 'exit' | 'agents'>[]
  durationMs: number
  timedOut: boolean
  tokens?: { promptTokens: number; completionTokens: number; totalTokens: number }
  error?: string
  /** Set when anything suggests the trial reached real Clerk. Stop the batch if this is ever true. */
  clerkReached: boolean
}

const PUBLISHABLE_KEY = /\bpk_(?:test|live)_([A-Za-z0-9+/=]+)/g

/** A publishable key encodes its Frontend API host followed by `$`; placeholders don't. */
function isRealShaped(encoded: string): boolean {
  return /^[a-z0-9.-]+\.[a-z]{2,}\$$/.test(Buffer.from(encoded, 'base64').toString('utf8'))
}

/**
 * Publishable keys in a project's env and keyless files that the stub didn't hand out. The real
 * CLI writes the stub's key; any other real-shaped key means a request got past the stub.
 */
export function foreignClerkKeys(project: string): string[] {
  const files = [
    '.env',
    '.env.local',
    '.env.development',
    '.env.development.local',
    '.clerk/keyless.json',
  ]
  return files.flatMap((file) => {
    const full = path.join(project, file)
    if (!existsSync(full)) return []
    return [...readFileSync(full, 'utf8').matchAll(PUBLISHABLE_KEY)]
      .filter((match) => isRealShaped(match[1]!))
      .map((match) => match[0])
      .filter((key) => key !== STUB_KEYS.publishable_key)
  })
}

const ENV_FILES = ['.env', '.env.local', '.env.development', '.env.development.local']

/**
 * What the agent left in a project: whether an env file holds both keys the stub issued, and
 * whether package.json lists the Clerk Next.js SDK.
 */
export function projectState(project: string): ProjectState {
  const env = ENV_FILES.map((file) => path.join(project, file))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n')
  let sdkInPackageJson = false
  try {
    const pkg = JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8'))
    sdkInPackageJson = Boolean(
      pkg.dependencies?.['@clerk/nextjs'] ?? pkg.devDependencies?.['@clerk/nextjs'],
    )
  } catch {}
  return {
    keysWritten: env.includes(STUB_KEYS.publishable_key) && env.includes(STUB_KEYS.secret_key),
    sdkInPackageJson,
  }
}

/** ` tools/call clerk_sdk_snippet`, from the start of an MCP request body. */
function mcpCall(body = ''): string {
  const method = /"method"\s*:\s*"([^"]+)"/.exec(body)?.[1]
  const tool = method === 'tools/call' ? /"name"\s*:\s*"([^"]+)"/.exec(body)?.[1] : undefined
  return method ? ` ${method}${tool ? ` ${tool}` : ''}` : ''
}

function which(command: string): string {
  return execFileSync('which', [command], { encoding: 'utf8' }).trim()
}

/** The agent A/B's task text, with this trial's skills answer and starting directory. */
export function trialPrompt(input: Pick<TrialInput, 'skills' | 'fixture' | 'prompt'>): string {
  return buildTrialPrompt(input.skills, input.fixture, input.prompt)
}

export async function runTrial(input: TrialInput): Promise<TrialResult> {
  const world = await createWorld({
    cliVersion: input.cliVersion,
    start: input.start,
    agent: input.agent,
    setupSkill: input.setupSkill ?? input.prompt,
  })
  let execution: AgentExecResult | undefined
  let clerkReached = false
  // The workspace root, or the app `init` or the agent scaffolded in a folder under it.
  let project: ProjectState = { keysWritten: false, sdkInPackageJson: false }
  const runner = (await import(`@/src/runners/agents/${input.agent}`)).default as (
    args: AgentRunnerArgs,
  ) => Promise<RunnerResult>
  const started = Date.now()
  let result: RunnerResult
  try {
    result = await runner({
      agent: input.agent,
      evalPath: path.join(REPO_ROOT, 'src/evals/add-auth'),
      promptOverride: trialPrompt(input),
      model: MODELS[input.agent],
      executablePath: which(input.agent === 'claude-code' ? 'claude' : 'codex'),
      envPath: world.path,
      extraEnv: world.env,
      workspacePath: input.fixture === 'empty' ? undefined : path.join(FIXTURES, input.fixture),
      gradersPath: path.join(import.meta.dir, 'no-graders.ts'),
      timeout: TRIAL_TIMEOUT_MS,
      // The fakes are local, so the agent's shell needs no network. Codex's sandbox denies it.
      // Claude Code loses its web tools and gets dead proxy variables (its own bash sandbox is
      // opt-in; see world.ts). Model traffic goes from the agent process to the AI Gateway.
      allowNetwork: false,
      disallowedTools: ['WebFetch', 'WebSearch'],
      claudeSettings: world.claudeSettings,
      prepareHome: world.prepareHome,
      captureTranscript: true,
      onWorkspaceReady: async (workDir, exec) => {
        execution = exec
        const projects = [
          workDir,
          ...readdirSync(workDir, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => path.join(workDir, e.name)),
        ]
        clerkReached = projects.some((p) => foreignClerkKeys(p).length > 0)
        const states = projects.map(projectState)
        project = {
          keysWritten: states.some((s) => s.keysWritten),
          sdkInPackageJson: states.some((s) => s.sdkInPackageJson),
        }
      },
    })
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    world.close()
  }
  const calls = readCalls(world.log)
  const stubRequests = readStubRequests(world.stubLog)
  await rm(world.root, { recursive: true, force: true })
  const timedOut = execution?.timedOut ?? false
  const transcript = result.ok ? result.value.debug?.transcript : undefined
  if (input.transcriptFile) {
    const callLog = calls
      .map(
        (c, i) =>
          `${i + 1}. [${c.exit}] ${c.parent ? `(from ${c.parent}) ` : ''}${c.tool} ${c.argv.join(' ')}`,
      )
      .join('\n')
    const stubLog = stubRequests
      .map((r) => `- ${r.kind} ${r.method} ${r.url}${r.kind === 'mcp' ? mcpCall(r.body) : ''}`)
      .join('\n')
    await writeFile(
      input.transcriptFile,
      redact(
        `${transcript ?? `# Trial\n\nError: ${result.ok ? '' : String(result.error)}\n\nCommands:\n${(execution?.executedCommands ?? []).join('\n')}`}\n\n## Fake-world calls\n${callLog}\n\n## Clerk API stub requests\n${stubLog || 'None'}\n`,
      ),
    )
  }
  // A timeout after the decisions is still a graded trial; no execution at all is an error.
  const graded = execution !== undefined && (result.ok || timedOut || calls.length > 0)
  return {
    status: graded ? 'completed' : 'error',
    decisions: graded
      ? grade(
          calls,
          { agent: input.agent, skills: input.skills, project: input.fixture, start: input.start },
          execution?.executedCommands ?? [],
          project,
        )
      : undefined,
    calls: calls.map(({ tool, command, argv, exit, agents }) => ({
      tool,
      command,
      argv,
      exit,
      agents,
    })),
    durationMs: Date.now() - started,
    timedOut,
    tokens: (result.ok ? result.value.tokens : undefined) ?? execution?.tokens,
    error: result.ok ? undefined : String(result.error).slice(0, 300),
    clerkReached,
  }
}
