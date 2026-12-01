/**
 * Tier 1 of the prompt gate: decision tests. See src/gate/README.md.
 *
 *   bun src/gate/decisions/cli.ts gate --repo skills|docs --head-dir D --main-dir D --out D
 *   bun src/gate/decisions/cli.ts replay --scenarios F --pr-prompt F --main-prompt F [--suite N] [--samples N] [--agents a,b] [--only id,id] --out F
 */
import { existsSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { AgentType } from '@/src/interfaces/agent'
import { lintPrompt, type LintFinding } from '../lint/rules'
import { DECISION_AGENTS, runAll, type Job, type Side } from './run'
import {
  parseScenarioFile,
  renderPrompt,
  SCENARIO_FILES,
  suitePromptPath,
  type ScenarioFile,
} from './scenarios'
import { judge, renderReport } from './verdict'

const [command = '', ...rest] = Bun.argv.slice(2)
const { values } = parseArgs({
  args: rest,
  options: {
    repo: { type: 'string' },
    'head-dir': { type: 'string' },
    'main-dir': { type: 'string' },
    out: { type: 'string' },
    scenarios: { type: 'string' },
    'pr-prompt': { type: 'string' },
    'main-prompt': { type: 'string' },
    suite: { type: 'string', default: '0' },
    samples: { type: 'string' },
    agents: { type: 'string' },
    only: { type: 'string' },
  },
  strict: true,
})

function required(name: keyof typeof values): string {
  const value = values[name]
  if (typeof value !== 'string' || !value) throw new Error(`--${name} is required`)
  return value
}

async function output(entries: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries(entries)) console.log(`${key}=${value}`)
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      Object.entries(entries)
        .map(([key, value]) => `${key}=${value.replace(/\n/g, ' ')}\n`)
        .join(''),
    )
  }
}

function runUrl(): string | undefined {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env
  return GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
    ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
    : undefined
}

type SuiteRun = { id: string; label: string; index: number; pr: string; main: string }

function jobsFor(
  file: ScenarioFile,
  suites: readonly SuiteRun[],
  filter: {
    samples?: number
    agents?: readonly AgentType[]
    only?: readonly string[]
  },
): Job[] {
  const jobs: Job[] = []
  const samples = filter.samples ?? file.samples
  for (const run of suites) {
    for (const scenario of file.suites[run.index]!.scenarios) {
      if (filter.only && !filter.only.includes(scenario.id)) continue
      for (const agent of scenario.agents ?? DECISION_AGENTS) {
        if (filter.agents && !filter.agents.includes(agent)) continue
        for (let sample = 1; sample <= samples; sample++) {
          // Interleave sides so a gateway slowdown hits both equally.
          for (const side of ['pr', 'main'] as Side[]) {
            jobs.push({ suite: run.id, scenario, agent, side, sample, prompt: run[side] })
          }
        }
      }
    }
  }
  return jobs
}

async function finish(file: ScenarioFile, suites: SuiteRun[], jobs: Job[], out: string) {
  const started = Date.now()
  const samples = await runAll(jobs)
  const ids = file.suites.map(
    (_, index) => suites.find((suite) => suite.index === index)?.id ?? `unused-${index}`,
  )
  const verdict = judge(file, ids, samples)
  const report = renderReport({ verdict, suites, runUrl: runUrl() })
  return { samples, verdict, report, seconds: Math.round((Date.now() - started) / 1000), out }
}

async function replay(): Promise<void> {
  const scenarioPath = required('scenarios')
  const file = parseScenarioFile(readFileSync(scenarioPath, 'utf8'))
  const index = Number(values.suite)
  const suite = file.suites[index]
  if (!suite) throw new Error(`No suite ${index} in ${scenarioPath}`)
  const run: SuiteRun = {
    id: `s${index}`,
    label: suite.prompt,
    index,
    pr: renderPrompt(suite, readFileSync(required('pr-prompt'), 'utf8')),
    main: renderPrompt(suite, readFileSync(required('main-prompt'), 'utf8')),
  }
  const jobs = jobsFor(file, [run], {
    samples: values.samples ? Number(values.samples) : undefined,
    agents: values.agents?.split(',') as AgentType[] | undefined,
    only: values.only?.split(','),
  })
  console.log(`Replaying ${jobs.length} samples`)
  const result = await finish(file, [run], jobs, required('out'))
  await writeFile(
    result.out,
    JSON.stringify({ verdict: result.verdict, samples: result.samples }, null, 2),
  )
  console.log(result.report)
  console.log(`${result.verdict.outcome}: ${result.verdict.description} (${result.seconds}s)`)
}

function read(root: string, file: string): string | undefined {
  const full = path.join(root, file)
  return existsSync(full) ? readFileSync(full, 'utf8') : undefined
}

/** Tier 0 and tier 1 for one PR: lint the PR's prompts, then compare decisions with `main`. */
async function gate(): Promise<void> {
  const repo = required('repo') as keyof typeof SCENARIO_FILES
  const headDir = required('head-dir')
  const mainDir = required('main-dir')
  const out = required('out')
  await mkdir(out, { recursive: true })
  const scenarioText = read(headDir, SCENARIO_FILES[repo])
  if (!scenarioText) {
    await writeFile(path.join(out, 'report.md'), '')
    await output({ state: 'success', description: 'No decision scenarios in this repository yet' })
    return
  }
  const file = parseScenarioFile(scenarioText)
  const findings: (LintFinding & { file: string })[] = []
  const suites: SuiteRun[] = []
  file.suites.forEach((suite, index) => {
    const promptPath = suitePromptPath(SCENARIO_FILES[repo], suite)
    const head = read(headDir, promptPath)
    if (head === undefined) throw new Error(`Scenario file names a missing prompt: ${promptPath}`)
    const main = read(mainDir, promptPath)
    findings.push(...lintPrompt(head, main).map((finding) => ({ ...finding, file: promptPath })))
    const pr = renderPrompt(suite, head)
    const base = main === undefined ? undefined : renderPrompt(suite, main)
    // A new prompt has nothing to regress from; lint still covers it.
    if (base !== undefined && base !== pr)
      suites.push({ id: `s${index}`, label: `\`${promptPath}\``, index, pr, main: base })
  })

  const lint = findings.length
    ? `### Prompt lint\n\n${findings.map((f) => `- ❌ \`${f.file}\` line ${f.line}: ${f.message}`).join('\n')}\n\n`
    : ''
  if (!suites.length) {
    await writeFile(path.join(out, 'report.md'), lint)
    await output(
      findings.length
        ? {
            state: 'failure',
            description: `Prompt lint: ${findings.length} problem(s). See the run summary.`,
          }
        : { state: 'success', description: 'Setup prompt text is unchanged from main' },
    )
    return
  }
  const jobs = jobsFor(file, suites, {})
  console.log(`Running ${jobs.length} decision samples for ${suites.length} changed prompt(s)`)
  const result = await finish(file, suites, jobs, out)
  await writeFile(path.join(out, 'samples.json'), JSON.stringify(result.samples, null, 2))
  await writeFile(path.join(out, 'verdict.json'), JSON.stringify(result.verdict, null, 2))
  await writeFile(path.join(out, 'report.md'), `${result.report}\n${lint}`)
  console.log(`${result.verdict.outcome} in ${result.seconds}s`)
  const failed = result.verdict.outcome !== 'pass' || findings.length > 0
  await output({
    state: failed ? 'failure' : 'success',
    description: findings.length
      ? `Prompt lint: ${findings.length} problem(s). ${result.verdict.description}`.slice(0, 140)
      : result.verdict.description,
  })
}

const commands: Record<string, () => Promise<void>> = { gate, replay }
const run = commands[command]
if (!run) {
  console.error(
    `Usage: bun src/gate/decisions/cli.ts <${Object.keys(commands).join('|')}> [options]`,
  )
  process.exit(1)
}
await run()
