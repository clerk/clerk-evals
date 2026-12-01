import { BLOCKING_DEFICIT, GATE_COMMENT_MARKER, GATE_CRITICAL_CHECKS, MAX_TRIALS } from './config'
import type { PromptPlan, PromptVariant } from '../prompts'
import { cellKey, cellLabel, resultsFor, type Cell, type Side, type TrialResult } from './plan'

export type CheckOutcome = 'ok' | 'warning' | 'regression'
export type CheckResult = {
  check: string
  pr: { passed: number; completed: number }
  main: { passed: number; completed: number }
  outcome: CheckOutcome
}
export type CellVerdict = Cell & {
  outcome: 'pass' | 'regression' | 'inconclusive'
  inconclusive: { pr: number; main: number }
  checks: CheckResult[]
}
export type GateVerdict = {
  outcome: 'pass' | 'regression' | 'inconclusive'
  cells: CellVerdict[]
  /** Commit status description, at most 140 characters. */
  description: string
}

function tally(results: readonly TrialResult[], check: string) {
  const completed = results.filter((result) => result.status === 'completed')
  return {
    passed: completed.filter((result) => result.graders?.[check] === true).length,
    completed: completed.length,
  }
}

/**
 * Compares pass rates without floating point. With `MAX_TRIALS` on both sides this is
 * "PR passes at least BLOCKING_DEFICIT fewer times than main".
 */
export function checkOutcome(
  pr: { passed: number; completed: number },
  main: { passed: number; completed: number },
): CheckOutcome {
  if (!pr.completed || !main.completed) return 'ok'
  const gap = main.passed * pr.completed - pr.passed * main.completed
  if (gap <= 0) return 'ok'
  return gap * MAX_TRIALS >= BLOCKING_DEFICIT * main.completed * pr.completed
    ? 'regression'
    : 'warning'
}

/**
 * `requiredTrials` is how many trials each side should have. A side with fewer, such as when a
 * matrix job crashed, makes the cell inconclusive unless it already shows a regression.
 */
export function judgeCell(
  cell: Cell,
  results: readonly TrialResult[],
  requiredTrials = 1,
): CellVerdict {
  const side = (name: Side) => resultsFor(results, cell, name)
  const inconclusive = {
    pr: side('pr').filter((result) => result.status === 'inconclusive').length,
    main: side('main').filter((result) => result.status === 'inconclusive').length,
  }
  const checks = GATE_CRITICAL_CHECKS.map((check) => {
    const pr = tally(side('pr'), check)
    const main = tally(side('main'), check)
    return { check, pr, main, outcome: checkOutcome(pr, main) }
  })
  const missing = side('pr').length < requiredTrials || side('main').length < requiredTrials
  const outcome = checks.some((check) => check.outcome === 'regression')
    ? 'regression'
    : inconclusive.pr || inconclusive.main || missing
      ? 'inconclusive'
      : 'pass'
  return { ...cell, outcome, inconclusive, checks }
}

export function judgeGate(
  cells: readonly Cell[],
  results: readonly TrialResult[],
  requiredTrials: (cell: Cell) => number = () => 1,
): GateVerdict {
  const verdicts = cells.map((cell) => judgeCell(cell, results, requiredTrials(cell)))
  const regressions = verdicts.filter((cell) => cell.outcome === 'regression')
  const inconclusive = verdicts.filter((cell) => cell.outcome === 'inconclusive')
  if (regressions.length) {
    const checks = [
      ...new Set(
        regressions.flatMap((cell) =>
          cell.checks.filter((check) => check.outcome === 'regression').map((check) => check.check),
        ),
      ),
    ]
    return {
      outcome: 'regression',
      cells: verdicts,
      description: truncate(
        `Regression in ${regressions.length} of ${verdicts.length} cells: ${checks.join(', ')}`,
      ),
    }
  }
  if (inconclusive.length) {
    return {
      outcome: 'inconclusive',
      cells: verdicts,
      description: truncate(
        `Inconclusive: repeated infrastructure errors in ${inconclusive.length} of ${verdicts.length} cells. Rerun the gate.`,
      ),
    }
  }
  return {
    outcome: 'pass',
    cells: verdicts,
    description: truncate(
      `No regression in ${verdicts.length} ${verdicts.length === 1 ? 'cell' : 'cells'}`,
    ),
  }
}

function truncate(value: string): string {
  return value.length <= 140 ? value : `${value.slice(0, 139)}…`
}

const OUTCOME_ICON = { pass: '✅', regression: '❌', inconclusive: '⚠️' } as const
const CHECK_ICON = { ok: '', warning: ' ⚠️', regression: ' ❌' } as const

/** Short names keep the per-check table narrow enough to read on a PR. */
const CHECK_LABEL: Record<string, string> = {
  ran_clerk_init: 'init',
  appropriate_init_flags: 'flags',
  correct_next_version: 'version',
  correct_middleware_file: 'middleware',
  provider_inside_body: 'provider',
  visible_auth_controls: 'controls',
  no_unrequested_account_commands: 'no acct cmds',
  hidden_functional_tests: 'builds',
}

/** Markdown for the PR comment and the job summary. `links` maps a cell key to transcript links. */
export function renderSummary(input: {
  verdict: GateVerdict
  variants: readonly PromptVariant[]
  prompts: PromptPlan
  versions: {
    cliVersion: string
    agentVersions: Record<string, string>
    models: Record<string, string>
  }
  headSha: string
  mainSha: string
  runUrl: string
  links: Record<string, { pr?: string; main?: string }>
  reusedBaselines: number
}): string {
  const { verdict } = input
  const heading = {
    pass: '✅ **Prompt eval gate passed**: no critical check got worse.',
    regression:
      '❌ **Prompt eval gate blocked this PR**: a critical check passes less often than on `main`.',
    inconclusive:
      '⚠️ **Prompt eval gate is inconclusive**: infrastructure errors repeated, so it can’t tell. Rerun it by adding the label again.',
  }[verdict.outcome]
  const lines = [
    GATE_COMMENT_MARKER,
    heading,
    '',
    `Commit \`${input.headSha.slice(0, 7)}\` vs \`main\` at \`${input.mainSha.slice(0, 7)}\`. Clerk CLI ${input.versions.cliVersion}; ${Object.entries(
      input.versions.agentVersions,
    )
      .map(([agent, version]) => `${agent} ${version} (${input.versions.models[agent]})`)
      .join(
        '; ',
      )}.${input.runUrl ? ` [Run](${input.runUrl})` : ''}${input.reusedBaselines ? `; reused \`main\` results for ${input.reusedBaselines} cells` : ''}.`,
    '',
    `Cells show PR / \`main\` passes. ❌ blocks: the PR passes at least ${BLOCKING_DEFICIT} fewer of ${MAX_TRIALS} trials. ⚠️ is a smaller drop. A cell with a failure gets up to ${MAX_TRIALS} trials per side.`,
  ]
  for (const variant of input.variants) {
    lines.push('', `### ${variant.label} (\`${variant.path}\`)`, '')
    const header = [
      'Cell',
      ...GATE_CRITICAL_CHECKS.map((check) => CHECK_LABEL[check] ?? check),
      'Transcripts',
    ]
    lines.push(`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`)
    for (const cell of verdict.cells.filter((cell) => cell.variant === variant.id)) {
      const link = input.links[cellKey(cell)] ?? {}
      const transcripts = [
        link.pr ? `[PR](${link.pr})` : '',
        link.main ? `[main](${link.main})` : '',
      ]
        .filter(Boolean)
        .join(' ')
      const extra =
        cell.inconclusive.pr || cell.inconclusive.main
          ? ` (${cell.inconclusive.pr + cell.inconclusive.main} inconclusive)`
          : ''
      lines.push(
        `| ${OUTCOME_ICON[cell.outcome]} ${cellLabel(cell)}${extra} | ${cell.checks
          .map(
            (check) =>
              `${check.pr.passed}/${check.pr.completed} · ${check.main.passed}/${check.main.completed}${CHECK_ICON[check.outcome]}`,
          )
          .join(' | ')} | ${transcripts || '—'} |`,
      )
    }
  }
  const notes = [
    ...input.prompts.unchanged.map((file) => `\`${file}\`: prompt text is identical to \`main\`.`),
    ...input.prompts.upstream.map(
      (file) => `\`${file}\`: matches clerk/skills \`main\`, which that repo's gate covers.`,
    ),
    ...input.prompts.untested.map(
      (file) => `\`${file}\`: changed, but the gate has no test cases for it.`,
    ),
  ]
  if (notes.length) lines.push('', ...notes.map((note) => `- ${note}`))
  lines.push(
    '',
    'Transcripts are redacted and kept for 14 days. A new commit makes this result stale; add the label again to rerun.',
  )
  return `${lines.join('\n')}\n`
}
