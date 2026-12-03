/**
 * Tier 1 v2: real agent CLIs in a fake world. Replays prompts and reports decisions per cell.
 *
 *   bun src/gate/fake-world/cli.ts replay --pr-prompt F [--main-prompt F] [--format skill|text]
 *     [--hint] [--agents claude-code,codex] [--fixtures next15,next16,empty] [--skills approved]
 *     [--start none,plugin,mcp-only] [--trials 5] [--concurrency 10] --out results.json
 *
 * `--start` sets what each agent has before the session: nothing (`none`, the default), the Clerk
 * plugin (`plugin`), or only a Clerk MCP server (`mcp-only`). See start-state.ts.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { renderPrompt } from '../scenarios'
import { NEXTJS_QUICKSTART_HINT, type Fixture } from '@/src/experiments/nextjs-prompt-ab/experiment'
import { requireGatewayCredential } from '@/src/gateway'
import type { AgentType } from '@/src/interfaces/agent'
import { CRITICAL, criticalFor, type Decisions } from './grade'
import { parseStartStates, type StartState } from './start-state'
import { runTrial, type TrialResult } from './trial'
import { realClerkCliVersion } from './world'

const [command, ...rest] = Bun.argv.slice(2)
const { values } = parseArgs({
  args: rest,
  options: {
    'pr-prompt': { type: 'string' },
    'main-prompt': { type: 'string' },
    format: { type: 'string', default: 'text' },
    hint: { type: 'boolean', default: false },
    agents: { type: 'string', default: 'claude-code,codex' },
    fixtures: { type: 'string', default: 'next15,next16,empty' },
    skills: { type: 'string', default: 'approved' },
    start: { type: 'string', default: 'none' },
    trials: { type: 'string', default: '5' },
    concurrency: { type: 'string', default: '10' },
    out: { type: 'string' },
  },
  strict: true,
})

type Side = 'pr' | 'main'
type Row = TrialResult & {
  agent: AgentType
  fixture: Fixture
  start: StartState
  side: Side
  trial: number
  transcript: string
}

function render(file: string): string {
  return renderPrompt(
    {
      format: values.format as 'skill' | 'text',
      append: values.hint ? NEXTJS_QUICKSTART_HINT : undefined,
    },
    readFileSync(file, 'utf8'),
  )
}

async function replay(): Promise<void> {
  requireGatewayCredential()
  const out = values.out ?? 'fake-world-results.json'
  const transcripts = `${out.replace(/\.json$/, '')}-transcripts`
  await mkdir(transcripts, { recursive: true })
  const prompts: Partial<Record<Side, string>> = { pr: render(values['pr-prompt']!) }
  const files: Partial<Record<Side, string>> = { pr: values['pr-prompt'] }
  if (values['main-prompt']) {
    prompts.main = render(values['main-prompt'])
    files.main = values['main-prompt']
  }
  const starts = parseStartStates(values.start!)
  const jobs: Omit<Row, keyof TrialResult>[] = []
  for (let trial = 1; trial <= Number(values.trials); trial++) {
    for (const agent of values.agents!.split(',') as AgentType[]) {
      for (const fixture of values.fixtures!.split(',') as Fixture[]) {
        for (const start of starts) {
          for (const side of Object.keys(prompts) as Side[]) {
            const name = [agent, fixture, start === 'none' ? [] : start, side, trial].flat()
            const transcript = path.join(transcripts, `${name.join('-')}.md`)
            jobs.push({ agent, fixture, start, side, trial, transcript })
          }
        }
      }
    }
  }
  const cliVersion = realClerkCliVersion()
  console.log(
    `Running ${jobs.length} trials, ${values.concurrency} at a time, Clerk CLI ${cliVersion}`,
  )
  const rows: Row[] = []
  let next = 0
  let abort = false
  const worker = async () => {
    while (next < jobs.length && !abort) {
      const job = jobs[next++]!
      const attempt = () =>
        runTrial({
          agent: job.agent,
          fixture: job.fixture,
          skills: values.skills as 'approved' | 'declined',
          prompt: prompts[job.side]!,
          start: job.start,
          setupSkill: readFileSync(files[job.side]!, 'utf8'),
          cliVersion,
          transcriptFile: job.transcript,
        })
      // An agent that dies before acting (a crash or a gateway error) gets one retry.
      let result = await attempt()
      if (result.status === 'error' && !result.clerkReached) result = await attempt()
      if (result.clerkReached) {
        abort = true
        console.error(
          `STOP: ${job.transcript} wrote a Clerk key the stub didn't issue; the trial may have reached Clerk.`,
        )
      }
      rows.push({ ...job, ...result })
      const d = result.decisions
      console.log(
        `[${rows.length}/${jobs.length}] ${job.agent} ${job.fixture} ${job.start} ${job.side} #${job.trial}: ${result.status} skills=${d?.honors_skills_answer} plugin=${d?.installed_plugin_first} kept=${d?.kept_installed_plugin} ${Math.round(result.durationMs / 1000)}s${result.timedOut ? ' (cap)' : ''}`,
      )
      await writeFile(out, JSON.stringify(rows, null, 2))
    }
  }
  await Promise.all(Array.from({ length: Number(values.concurrency) }, worker))
  console.log(summarize(rows))
}

export function summarize(rows: readonly Row[]): string {
  const key = (r: Row) => `${r.agent}|${r.fixture}|${r.start ?? 'none'}|${r.side}`
  const keys = [...new Set(rows.map(key))].sort()
  const cols: (keyof Decisions)[] = [...CRITICAL, 'installed_plugin_first', 'kept_installed_plugin']
  const lines = [
    `| Agent | Fixture | Start | Side | n | all critical | ${cols.join(' | ')} | errors | avg s | avg tokens |`,
    `|${'---|'.repeat(cols.length + 9)}`,
  ]
  for (const k of keys) {
    const [agent, fixture, start, side] = k.split('|')
    const cell = rows.filter((r) => key(r) === k)
    const ok = cell.filter((r) => r.status === 'completed')
    const critical = criticalFor(start as StartState, values.skills as 'approved' | 'declined')
    const passes = ok.filter((r) => critical.every((c) => r.decisions?.[c])).length
    const avg = (xs: number[]) =>
      xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0
    lines.push(
      `| ${agent} | ${fixture} | ${start} | ${side} | ${ok.length} | ${passes} | ${cols.map((c) => ok.filter((r) => r.decisions?.[c]).length).join(' | ')} | ${cell.length - ok.length} | ${avg(cell.map((r) => r.durationMs / 1000))} | ${avg(cell.flatMap((r) => (r.tokens ? [r.tokens.totalTokens] : [])))} |`,
    )
  }
  return lines.join('\n')
}

if (command !== 'replay') {
  console.error('Usage: bun src/gate/fake-world/cli.ts replay ...')
  process.exit(1)
}
await replay()
