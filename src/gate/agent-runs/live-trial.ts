import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { CRITICAL_CHECKS } from '@/src/experiments/nextjs-prompt-ab/experiment'
import type { RunnerResult } from '@/src/interfaces'
import type { AgentExecResult, AgentRunnerArgs } from '@/src/interfaces/agent'
import { buildAgentPrompt, buildAgentTranscript } from '@/src/runners/agents/shared'
import type { Cell } from '../plan'
import { trialPrompt } from '../scenarios'

const REPO_ROOT = path.resolve(import.meta.dir, '../../..')
const EXPERIMENT = path.join(REPO_ROOT, 'src/experiments/nextjs-prompt-ab')

export type Attempt =
  | {
      kind: 'completed'
      checks: Record<string, boolean>
      error?: string
      transcript: string
      tokens?: number
    }
  | { kind: 'infrastructure'; error: string; transcript: string; tokens?: number }

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function commandOutput(file: string, args: string[]): string {
  return execFileSync(file, args, { encoding: 'utf8', timeout: 30_000 }).trim()
}

/**
 * Tier 2: one full agent run that creates a real accountless app and builds the result.
 * Runs one trial once. Any runner error other than an agent timeout is an infrastructure error:
 * the Clerk CLI's provisioning warning without a provisioned app, an agent crash, or a gateway
 * failure. A timeout is a completed trial that failed every critical check.
 */
export async function attemptLiveTrial(args: {
  shard: Cell
  prompt: string
  model: string
  claimsDir?: string
  label: string
}): Promise<Attempt> {
  const { shard } = args
  const promptOverride = trialPrompt(shard.skills, shard.fixture, args.prompt)
  const evalPath = path.join(REPO_ROOT, 'src/evals/add-auth')
  const fullPrompt = await buildAgentPrompt(evalPath, promptOverride)
  const executable = shard.agent === 'claude-code' ? 'claude' : 'codex'
  let execution: AgentExecResult | undefined
  let provisioningFailed = false
  const runner = (await import(`@/src/runners/agents/${shard.agent}`)).default as (
    args: AgentRunnerArgs,
  ) => Promise<RunnerResult>
  const runnerArgs: AgentRunnerArgs = {
    agent: shard.agent,
    evalPath,
    promptOverride,
    model: args.model,
    executablePath: commandOutput('which', [executable]),
    envPath: process.env.PATH ?? '',
    workspacePath:
      shard.fixture === 'empty' ? undefined : path.join(EXPERIMENT, 'fixtures', shard.fixture),
    gradersPath: path.join(
      REPO_ROOT,
      'src/gate/agent-runs/graders',
      `${shard.fixture}-${shard.skills}.ts`,
    ),
    verification: { testsPath: path.join(EXPERIMENT, 'hidden-tests') },
    // Accountless clerk init must reach Clerk from inside Codex's sandbox.
    allowNetwork: true,
    captureTranscript: true,
    onWorkspaceReady: async (workDir, result) => {
      execution = result
      const projects = [
        workDir,
        ...readdirSync(workDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(workDir, entry.name)),
      ]
      if (args.claimsDir) await keepClaimFiles(projects, args.claimsDir, args.label)
      const provisioned = projects.some(
        (project) =>
          existsSync(path.join(project, '.clerk/keyless.json')) &&
          existsSync(path.join(project, '.env.local')),
      )
      provisioningFailed = Boolean(result.provisioningWarning && !provisioned)
      if (provisioningFailed) {
        throw new Error('Clerk CLI reported development-key provisioning failure')
      }
    },
  }

  let result: RunnerResult
  try {
    result = await runner(runnerArgs)
  } catch (error) {
    result = { ok: false, error: errorMessage(error) }
  }
  const transcript =
    result.ok && result.value.debug?.transcript
      ? result.value.debug.transcript
      : execution
        ? buildAgentTranscript({
            agentLabel: shard.agent,
            prompt: fullPrompt,
            result: execution,
            graderResults: [],
            gradingArtifact: `## Final response\n\n${execution.output}`,
          })
        : `# ${shard.agent} trial\n\n## Prompt\n\n${fullPrompt}\n`
  if (result.ok) {
    return {
      kind: 'completed',
      checks: Object.fromEntries(result.value.graderResults ?? []),
      transcript,
      tokens: result.value.tokens?.totalTokens,
    }
  }
  const error = errorMessage(result.error)
  if (execution?.timedOut && !provisioningFailed && /^Timeout after \d+ms$/.test(error)) {
    return {
      kind: 'completed',
      checks: Object.fromEntries(CRITICAL_CHECKS.map((name) => [name, false])),
      error,
      transcript: `${transcript}\n## Trial error\n${error}\n`,
    }
  }
  return { kind: 'infrastructure', error, transcript: `${transcript}\n## Trial error\n${error}\n` }
}

/** Local runs keep accountless claim files, which are credentials, in a private directory. */
async function keepClaimFiles(projects: string[], claimsDir: string, label: string): Promise<void> {
  const keyless = projects
    .flatMap((project) => [
      path.join(project, '.clerk/keyless.json'),
      path.join(project, '.clerk/.tmp/keyless.json'),
    ])
    .filter(existsSync)
  if (!keyless.length) return
  await mkdir(claimsDir, { recursive: true, mode: 0o700 })
  const directory = await mkdtemp(path.join(claimsDir, `${label}-`))
  await chmod(directory, 0o700)
  for (const [index, file] of keyless.entries()) {
    const target = path.join(directory, `keyless-${index + 1}.json`)
    await copyFile(file, target)
    await chmod(target, 0o600)
  }
}
