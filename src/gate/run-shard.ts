import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { attemptLiveTrial, type Attempt } from './agent-runs/live-trial'
import { redact } from './agent-runs/redact'
import { runTrial } from './fake-world/trial'
import { realClerkCliVersion } from './fake-world/world'
import type { Mode } from './modes'
import { criticalChecksFor, type Shard, type TrialResult, type Versions } from './plan'
import type { PromptVariant } from './prompts'

export function currentCliVersion(): string {
  return execFileSync('npm', ['view', 'clerk@latest', 'version', '--prefer-online'], {
    encoding: 'utf8',
    timeout: 30_000,
  }).trim()
}

/** One attempt in the fake world: a crash before the agent acts is an infrastructure error. */
async function attemptDecisionTrial(
  shard: Shard,
  prompt: string,
  setupSkill: string,
  cliVersion: string,
  transcriptFile: string,
): Promise<Attempt> {
  const result = await runTrial({
    agent: shard.agent,
    fixture: shard.fixture,
    skills: shard.skills,
    start: shard.start,
    prompt,
    setupSkill,
    cliVersion,
    transcriptFile,
  })
  if (result.clerkReached) {
    // Never retry or count a trial that may have reached Clerk.
    throw new Error('A trial wrote a Clerk key the stub did not issue; stopping.')
  }
  const transcript = await readFile(transcriptFile, 'utf8').catch(() => '')
  return result.status === 'completed'
    ? {
        kind: 'completed',
        checks: { ...result.decisions },
        transcript,
        tokens: result.tokens?.totalTokens,
      }
    : { kind: 'infrastructure', error: result.error ?? 'agent did not run', transcript }
}

/** Runs a shard's trials at the same time, retrying each infrastructure error once. */
export async function runShard(input: {
  mode: Mode
  shard: Shard
  variant: PromptVariant
  versions: Versions
  outDir: string
  claimsDir?: string
  runUrl?: string
  /** Text the suite appends to the prompt, which the `plugin` state's skill copy leaves out. */
  append?: string
}): Promise<TrialResult[]> {
  const { mode, shard, variant, versions } = input
  const prompt = variant[shard.side].content
  const append = input.append?.trim()
  const setupSkill =
    append && prompt.endsWith(append) ? prompt.slice(0, -append.length).trim() : prompt
  await mkdir(path.join(input.outDir, 'transcripts'), { recursive: true })
  const secrets = [
    process.env.VERCEL_AI_GATEWAY_API_KEY ?? '',
    process.env.AI_GATEWAY_API_KEY ?? '',
  ]
  // Live runs use clerk@latest; the fake world runs the CLI the workflow installed.
  const cliAtStart = mode.name === 'agent-runs' ? currentCliVersion() : realClerkCliVersion()
  const cell = {
    variant: shard.variant,
    scenario: shard.scenario,
    agent: shard.agent,
    fixture: shard.fixture,
    skills: shard.skills,
    ...(shard.start ? { start: shard.start } : {}),
  }
  const results = await Promise.all(
    shard.trials.map(async (trial): Promise<TrialResult> => {
      const label = `${shard.id}-trial${trial}`
      const transcript = `transcripts/${label}.md`
      const transcriptFile = path.join(input.outDir, transcript)
      const base = {
        ...cell,
        side: shard.side,
        trial,
        shard: shard.id,
        runUrl: input.runUrl,
        cliVersion: cliAtStart,
      }
      if (cliAtStart !== versions.cliVersion) {
        const error = `The Clerk CLI is ${cliAtStart}, but the run planned ${versions.cliVersion}`
        return { ...base, status: 'inconclusive', error, attempts: 0, durationMs: 0 }
      }
      const started = Date.now()
      const transcripts: string[] = []
      let attempt: Attempt | undefined
      let attempts = 0
      while (attempts < 2) {
        attempts++
        console.log(`[start] ${label} attempt ${attempts}`)
        attempt =
          mode.name === 'decisions'
            ? await attemptDecisionTrial(
                shard,
                prompt,
                setupSkill,
                versions.cliVersion,
                transcriptFile,
              )
            : await attemptLiveTrial({
                shard: cell,
                prompt,
                model: versions.models[shard.agent],
                claimsDir: input.claimsDir,
                label,
              })
        transcripts.push(`# Attempt ${attempts}\n\n${attempt.transcript}`)
        console.log(`[done] ${label} attempt ${attempts}: ${attempt.kind}`)
        if (attempt.kind === 'completed') break
      }
      await writeFile(transcriptFile, redact(transcripts.join('\n\n---\n\n'), secrets))
      const done = attempt!
      const common = {
        ...base,
        attempts,
        durationMs: Date.now() - started,
        transcript,
        tokens: done.tokens,
      }
      if (done.kind === 'infrastructure') {
        return { ...common, status: 'inconclusive', error: redact(done.error, secrets) }
      }
      // A missing critical check counts as a failure.
      const checks = { ...done.checks }
      for (const check of criticalChecksFor(mode, cell)) checks[check] = checks[check] === true
      return { ...common, status: 'completed', checks, error: done.error }
    }),
  )
  if (mode.name === 'agent-runs') {
    const cliAtEnd = currentCliVersion()
    if (cliAtEnd !== versions.cliVersion) {
      return results.map((result) => ({
        ...result,
        status: 'inconclusive',
        error: `clerk@latest changed to ${cliAtEnd} during the run`,
      }))
    }
  }
  return results
}
