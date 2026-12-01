import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Fixture } from '@/src/experiments/nextjs-prompt-ab/experiment'
import type { RunnerResult } from '@/src/interfaces'
import type { AgentExecResult, AgentRunnerArgs, AgentType } from '@/src/interfaces/agent'
import { redact } from '../agent-runs/redact'
import { MODELS } from '../modes'
import { trialPrompt as buildTrialPrompt } from '../scenarios'
import { grade, type Decisions } from './grade'
import { createWorld, readCalls, type Call } from './world'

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
  /** Set when anything suggests a real Clerk tool ran. Stop the batch if this is ever true. */
  realCliSuspected: boolean
}

function which(command: string): string {
  return execFileSync('which', [command], { encoding: 'utf8' }).trim()
}

/** The agent A/B's task text, with this trial's skills answer and starting directory. */
export function trialPrompt(input: Pick<TrialInput, 'skills' | 'fixture' | 'prompt'>): string {
  return buildTrialPrompt(input.skills, input.fixture, input.prompt)
}

export async function runTrial(input: TrialInput): Promise<TrialResult> {
  const world = await createWorld({ cliVersion: input.cliVersion })
  let execution: AgentExecResult | undefined
  let realCliSuspected = false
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
      captureTranscript: true,
      onWorkspaceReady: async (workDir, exec) => {
        execution = exec
        // The fake never writes keyless files; a real `clerk init` always does.
        const projects = [
          workDir,
          ...readdirSync(workDir, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => path.join(workDir, e.name)),
        ]
        realCliSuspected = projects.some((p) => existsSync(path.join(p, '.clerk')))
      },
    })
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  const calls = readCalls(world.log)
  await rm(world.root, { recursive: true, force: true })
  const timedOut = execution?.timedOut ?? false
  const transcript = result.ok ? result.value.debug?.transcript : undefined
  if (input.transcriptFile) {
    const callLog = calls
      .map((c, i) => `${i + 1}. [${c.exit}] ${c.tool} ${c.argv.join(' ')}`)
      .join('\n')
    await writeFile(
      input.transcriptFile,
      redact(
        `${transcript ?? `# Trial\n\nError: ${result.ok ? '' : String(result.error)}\n\nCommands:\n${(execution?.executedCommands ?? []).join('\n')}`}\n\n## Fake-world calls\n${callLog}\n`,
      ),
    )
  }
  // A timeout after the decisions is still a graded trial; no execution at all is an error.
  const graded = execution !== undefined && (result.ok || timedOut || calls.length > 0)
  return {
    status: graded ? 'completed' : 'error',
    decisions: graded
      ? grade(calls, { agent: input.agent, skills: input.skills, project: input.fixture })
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
    realCliSuspected,
  }
}
