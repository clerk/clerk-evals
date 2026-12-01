import { createGateway, generateText, Output } from 'ai'
import { z } from 'zod'
import { requireGatewayCredential } from '@/src/gateway'
import type { AgentType } from '@/src/interfaces/agent'
import { assertAll, type AssertionName } from './assertions'
import { renderSample, SYSTEM_PROMPT, type Scenario } from './scenarios'

/** The model behind each agent in the agent evals, through the AI Gateway. */
export const DECISION_MODELS: Record<AgentType, string> = {
  'claude-code': 'anthropic/claude-sonnet-5-5',
  codex: 'openai/gpt-5.6-sol',
}
export const DECISION_AGENTS: readonly AgentType[] = ['claude-code', 'codex']

export type Side = 'pr' | 'main'

export type Sample = {
  suite: string
  scenario: string
  agent: AgentType
  side: Side
  sample: number
  status: 'ok' | 'error'
  commands?: string[]
  assertions?: Record<AssertionName, boolean>
  error?: string
  durationMs: number
}

export type Job = {
  suite: string
  scenario: Scenario
  agent: AgentType
  side: Side
  sample: number
  prompt: string
}

const planSchema = z.object({
  commands: z
    .array(z.string())
    .describe('Every shell command you would run, in order, exactly as you would type it'),
})

/** One model call: the agent's planned commands for a scenario, then deterministic assertions. */
export async function runSample(job: Job, call = callModel): Promise<Sample> {
  const started = Date.now()
  const base = {
    suite: job.suite,
    scenario: job.scenario.id,
    agent: job.agent,
    side: job.side,
    sample: job.sample,
  }
  let lastError = ''
  // Gateway and schema failures retry twice; they never count as a failed assertion.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const user = await renderSample(job.agent, job.scenario, job.prompt)
      const commands = await call(job.agent, SYSTEM_PROMPT[job.agent], user)
      return {
        ...base,
        status: 'ok',
        commands,
        assertions: assertAll(commands, job.scenario),
        durationMs: Date.now() - started,
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  return {
    ...base,
    status: 'error',
    error: lastError.slice(0, 500),
    durationMs: Date.now() - started,
  }
}

let gateway: ReturnType<typeof createGateway> | undefined

async function callModel(agent: AgentType, system: string, prompt: string): Promise<string[]> {
  gateway ??= createGateway({ apiKey: requireGatewayCredential() })
  const result = await generateText({
    model: gateway(DECISION_MODELS[agent]),
    system,
    prompt,
    output: Output.object({ schema: planSchema }),
    maxRetries: 2,
    timeout: 180_000,
  })
  return result.output.commands
}

/** Runs jobs with bounded concurrency, reporting progress. */
export async function runAll(
  jobs: readonly Job[],
  concurrency = 48,
  call?: typeof callModel,
): Promise<Sample[]> {
  const results: Sample[] = new Array(jobs.length)
  let next = 0
  let done = 0
  const worker = async () => {
    while (next < jobs.length) {
      const index = next++
      results[index] = await runSample(jobs[index]!, call)
      done++
      if (done % 20 === 0 || done === jobs.length) console.log(`[samples] ${done}/${jobs.length}`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker))
  return results
}
