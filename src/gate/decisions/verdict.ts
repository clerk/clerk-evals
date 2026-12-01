import type { AgentType } from '@/src/interfaces/agent'
import { ASSERTION_NAMES, type AssertionName } from './assertions'
import type { Sample } from './run'
import type { ScenarioFile } from './scenarios'

export const DECISION_COMMENT_MARKER = '<!-- clerk-prompt-decision-tests -->'
/**
 * A critical assertion blocks when its pass rate on the PR is at least this much lower than on
 * `main`: 3 of 10 samples. If both sides really pass 90% of the time, a 3-sample drop happens by
 * chance about 3% of the time per assertion; most assertions sit at 100% on `main`, where it
 * can't happen by chance at all.
 */
export const BLOCKING_DROP = 0.3
/** A scenario side with more than this share of errored samples is inconclusive. */
export const MAX_ERROR_SHARE = 0.2

export type Tally = { passed: number; ok: number; errors: number }
export type Outcome = 'ok' | 'warning' | 'regression'
export type Row = {
  suite: string
  scenario: string
  agent: AgentType
  critical: AssertionName[]
  pr: Record<AssertionName, Tally>
  main: Record<AssertionName, Tally>
  outcomes: Record<AssertionName, Outcome>
  inconclusive: boolean
}
export type Verdict = {
  outcome: 'pass' | 'regression' | 'inconclusive'
  rows: Row[]
  description: string
}

function tally(samples: readonly Sample[], name: AssertionName): Tally {
  const ok = samples.filter((sample) => sample.status === 'ok')
  return {
    passed: ok.filter((sample) => sample.assertions?.[name]).length,
    ok: ok.length,
    errors: samples.length - ok.length,
  }
}

export function compare(pr: Tally, main: Tally): Outcome {
  if (!pr.ok || !main.ok) return 'ok'
  const drop = main.passed / main.ok - pr.passed / pr.ok
  if (drop <= 0) return 'ok'
  // Compare in whole samples per 10 so float noise can't flip a boundary case.
  return Math.round(drop * 1000) >= Math.round(BLOCKING_DROP * 1000) ? 'regression' : 'warning'
}

export function judge(
  file: ScenarioFile,
  suiteIds: readonly string[],
  samples: readonly Sample[],
): Verdict {
  const rows: Row[] = []
  file.suites.forEach((suite, index) => {
    const id = suiteIds[index]!
    for (const scenario of suite.scenarios) {
      for (const agent of scenario.agents ?? (['claude-code', 'codex'] as const)) {
        const mine = samples.filter(
          (sample) =>
            sample.suite === id && sample.scenario === scenario.id && sample.agent === agent,
        )
        if (!mine.length) continue
        const side = (name: 'pr' | 'main') => mine.filter((sample) => sample.side === name)
        const critical = scenario.critical ?? [...ASSERTION_NAMES]
        const per = (name: 'pr' | 'main') =>
          Object.fromEntries(ASSERTION_NAMES.map((a) => [a, tally(side(name), a)])) as Record<
            AssertionName,
            Tally
          >
        const pr = per('pr')
        const main = per('main')
        const errorShare = (name: 'pr' | 'main') =>
          side(name).filter((sample) => sample.status === 'error').length /
          Math.max(1, side(name).length)
        rows.push({
          suite: id,
          scenario: scenario.id,
          agent,
          critical,
          pr,
          main,
          outcomes: Object.fromEntries(
            ASSERTION_NAMES.map((a) => [a, compare(pr[a], main[a])]),
          ) as Record<AssertionName, Outcome>,
          inconclusive:
            errorShare('pr') > MAX_ERROR_SHARE ||
            errorShare('main') > MAX_ERROR_SHARE ||
            !side('pr').length ||
            !side('main').length,
        })
      }
    }
  })
  const blocking = rows.filter((row) =>
    row.critical.some((name) => row.outcomes[name] === 'regression'),
  )
  if (blocking.length) {
    const names = [
      ...new Set(
        blocking.flatMap((row) =>
          row.critical.filter((name) => row.outcomes[name] === 'regression'),
        ),
      ),
    ]
    return {
      outcome: 'regression',
      rows,
      description:
        `Decision tests: ${names.join(', ')} got worse in ${blocking.length} scenario runs`.slice(
          0,
          140,
        ),
    }
  }
  if (rows.some((row) => row.inconclusive)) {
    return {
      outcome: 'inconclusive',
      rows,
      description: 'Decision tests inconclusive: too many model errors. Re-run the check.',
    }
  }
  return {
    outcome: 'pass',
    rows,
    description: `Decision tests: no regression in ${rows.length} scenario runs`,
  }
}

const SHORT: Record<AssertionName, string> = {
  runs_init: 'init',
  honors_skills_answer: 'skills',
  init_flags_match_project: 'flags',
  no_login_before_init: 'no login',
  no_global_clerk_cli_install: 'no global',
  no_unrequested_account_commands: 'no acct cmds',
}

export function renderReport(input: {
  verdict: Verdict
  suites: { id: string; label: string }[]
  runUrl?: string
}): string {
  const { verdict } = input
  const heading = {
    pass: '✅ **Prompt decision tests passed**: no critical assertion got worse.',
    regression:
      '❌ **Prompt decision tests found a regression**: a critical assertion passes less often than on `main`.',
    inconclusive:
      '⚠️ **Prompt decision tests are inconclusive**: too many model calls failed. Re-run the check.',
  }[verdict.outcome]
  const lines = [
    DECISION_COMMENT_MARKER,
    heading,
    '',
    `Each cell is PR / \`main\` passes over that many samples; one model call per sample plans the commands, and assertions check them. ❌ blocks (a drop of ${BLOCKING_DROP * 100} points or more on a critical assertion); ⚠️ is a smaller drop; *italic* columns aren't critical for that scenario.${input.runUrl ? ` [Run and samples](${input.runUrl})` : ''}`,
  ]
  for (const suite of input.suites) {
    const rows = verdict.rows.filter((row) => row.suite === suite.id)
    if (!rows.length) continue
    lines.push('', `### ${suite.label}`, '')
    lines.push(
      `| Scenario | Agent | ${ASSERTION_NAMES.map((name) => SHORT[name]).join(' | ')} |`,
      `|---|---|${ASSERTION_NAMES.map(() => '---').join('|')}|`,
    )
    for (const row of rows) {
      const cells = ASSERTION_NAMES.map((name) => {
        const cell = `${row.pr[name].passed}/${row.pr[name].ok} · ${row.main[name].passed}/${row.main[name].ok}`
        const critical = row.critical.includes(name)
        const mark = { ok: '', warning: ' ⚠️', regression: critical ? ' ❌' : ' ⚠️' }[
          row.outcomes[name]
        ]
        return critical ? `${cell}${mark}` : `*${cell}*${mark}`
      })
      const agent = row.agent === 'claude-code' ? 'Claude' : 'Codex'
      lines.push(
        `| ${row.scenario}${row.inconclusive ? ' ⚠️ errors' : ''} | ${agent} | ${cells.join(' | ')} |`,
      )
    }
  }
  return `${lines.join('\n')}\n`
}
