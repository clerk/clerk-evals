import { BLOCKING_DEFICIT, FISHER_ALPHA, type Mode } from './modes'
import {
  agentLabel,
  cellKey,
  criticalChecksFor,
  resultsFor,
  type Cell,
  type Side,
  type TrialResult,
} from './plan'
import type { PromptPlan, PromptVariant } from './prompts'

export type CheckOutcome = 'ok' | 'warning' | 'regression'
export type Tally = { passed: number; completed: number }
export type CheckResult = { check: string; pr: Tally; main: Tally; outcome: CheckOutcome }
export type CellVerdict = Cell & {
  outcome: 'pass' | 'regression' | 'inconclusive'
  inconclusive: { pr: number; main: number }
  checks: CheckResult[]
}
export type GateVerdict = {
  outcome: 'pass' | 'regression' | 'inconclusive' | 'lint'
  cells: CellVerdict[]
  /** Commit status description, at most 140 characters. */
  description: string
}

function logFactorial(n: number): number {
  let sum = 0
  for (let i = 2; i <= n; i++) sum += Math.log(i)
  return sum
}

/**
 * One-sided Fisher exact test: the probability of the PR passing this few times or fewer if both
 * sides shared one pass rate, given the totals.
 */
export function fisherLess(pr: Tally, main: Tally): number {
  const passes = pr.passed + main.passed
  const total = pr.completed + main.completed
  const failures = total - passes
  const base =
    logFactorial(passes) +
    logFactorial(failures) +
    logFactorial(pr.completed) +
    logFactorial(main.completed) -
    logFactorial(total)
  let p = 0
  for (let x = 0; x <= pr.passed; x++) {
    const y = passes - x
    if (y < 0 || y > main.completed || pr.completed - x > failures) continue
    p += Math.exp(
      base -
        logFactorial(x) -
        logFactorial(pr.completed - x) -
        logFactorial(y) -
        logFactorial(main.completed - y),
    )
  }
  return Math.min(1, p)
}

export function checkOutcome(mode: Mode, pr: Tally, main: Tally): CheckOutcome {
  if (!pr.completed || !main.completed) return 'ok'
  const gap = main.passed * pr.completed - pr.passed * main.completed
  if (gap <= 0) return 'ok'
  const blocks =
    mode.rule === 'fisher'
      ? fisherLess(pr, main) < FISHER_ALPHA
      : gap * mode.maxTrials >= BLOCKING_DEFICIT * main.completed * pr.completed
  return blocks ? 'regression' : 'warning'
}

function tally(results: readonly TrialResult[], check: string): Tally {
  const completed = results.filter((result) => result.status === 'completed')
  return {
    passed: completed.filter((result) => result.checks?.[check] === true).length,
    completed: completed.length,
  }
}

/** A side with fewer than `requiredTrials` results, such as after a crashed job, is inconclusive. */
export function judgeCell(
  mode: Mode,
  cell: Cell,
  results: readonly TrialResult[],
  requiredTrials = 1,
): CellVerdict {
  const side = (name: Side) => resultsFor(results, cell, name)
  const inconclusive = {
    pr: side('pr').filter((result) => result.status === 'inconclusive').length,
    main: side('main').filter((result) => result.status === 'inconclusive').length,
  }
  const checks = criticalChecksFor(mode, cell).map((check) => {
    const pr = tally(side('pr'), check)
    const main = tally(side('main'), check)
    return { check, pr, main, outcome: checkOutcome(mode, pr, main) }
  })
  const missing = side('pr').length < requiredTrials || side('main').length < requiredTrials
  const outcome = checks.some((check) => check.outcome === 'regression')
    ? 'regression'
    : inconclusive.pr || inconclusive.main || missing
      ? 'inconclusive'
      : 'pass'
  return { ...cell, outcome, inconclusive, checks }
}

function truncate(value: string): string {
  return value.length <= 140 ? value : `${value.slice(0, 139)}…`
}

export function judgeGate(
  mode: Mode,
  cells: readonly Cell[],
  results: readonly TrialResult[],
  requiredTrials: (cell: Cell) => number = () => 1,
  lintProblems = 0,
): GateVerdict {
  const verdicts = cells.map((cell) => judgeCell(mode, cell, results, requiredTrials(cell)))
  const regressions = verdicts.filter((cell) => cell.outcome === 'regression')
  const inconclusive = verdicts.filter((cell) => cell.outcome === 'inconclusive')
  const lint = lintProblems ? ` Prompt lint: ${lintProblems} problem(s).` : ''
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
        `Worse than main in ${regressions.length} of ${verdicts.length} cases: ${checks.join(', ')}.${lint}`,
      ),
    }
  }
  if (inconclusive.length) {
    return {
      outcome: 'inconclusive',
      cells: verdicts,
      description: truncate(
        `Inconclusive: repeated errors in ${inconclusive.length} of ${verdicts.length} cases. Rerun the check.${lint}`,
      ),
    }
  }
  if (lintProblems) {
    return { outcome: 'lint', cells: verdicts, description: truncate(lint.trim()) }
  }
  return {
    outcome: 'pass',
    cells: verdicts,
    description: truncate(
      verdicts.length
        ? `No regression in ${verdicts.length} ${verdicts.length === 1 ? 'case' : 'cases'}`
        : 'No setup prompt text changed',
    ),
  }
}

/** Short names keep the per-check table narrow enough to read on a PR. */
const CHECK_LABEL: Record<string, string> = {
  wrote_dev_keys: 'keys',
  installed_clerk_sdk: 'SDK',
  ran_init: 'init',
  honors_skills_answer: 'skills',
  init_flags_match_project: 'flags',
  no_login_before_init: 'no login',
  no_global_clerk_cli_install: 'no global CLI',
  no_unrequested_account_commands: 'no acct cmds',
  installed_plugin_first: 'plugin',
  kept_installed_plugin: 'kept plugin',
  ran_clerk_init: 'init',
  appropriate_init_flags: 'flags',
  correct_next_version: 'version',
  correct_middleware_file: 'middleware',
  provider_inside_body: 'provider',
  visible_auth_controls: 'controls',
  hidden_functional_tests: 'builds',
}

const ICON = { pass: '✅', regression: '❌', inconclusive: '⚠️' } as const
const MARK = { ok: '', warning: ' ⚠️', regression: ' ❌' } as const

export function renderSummary(input: {
  mode: Mode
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
  const { mode, verdict } = input
  const heading = {
    pass: `✅ **${mode.title} passed**: no critical check got worse.`,
    regression: `❌ **${mode.title} blocked this PR**: a critical check passes less often than on \`main\`.`,
    inconclusive: `⚠️ **${mode.title} are inconclusive**: errors repeated, so the check can't tell. Rerun it.`,
    lint: `❌ **${mode.title}: prompt lint failed.**`,
  }[verdict.outcome]
  const rule =
    mode.rule === 'fisher'
      ? `❌ blocks: the PR passes less often than \`main\` with one-sided Fisher p < ${FISHER_ALPHA}.`
      : `❌ blocks: the PR passes at least ${BLOCKING_DEFICIT} fewer of ${mode.maxTrials} trials.`
  const lines = [
    mode.commentMarker,
    heading,
    '',
    `Commit \`${input.headSha.slice(0, 7)}\` vs \`main\` at \`${input.mainSha.slice(0, 7)}\`. Clerk CLI ${input.versions.cliVersion}; ${Object.entries(
      input.versions.agentVersions,
    )
      .map(([agent, version]) => `${agent} ${version} (${input.versions.models[agent]})`)
      .join(
        '; ',
      )}.${input.runUrl ? ` [Run](${input.runUrl})` : ''}${input.reusedBaselines ? ` Reused \`main\` results for ${input.reusedBaselines} cases.` : ''}`,
    '',
    `Cells show PR · \`main\` passes. ${rule} ⚠️ is a smaller drop. A case with any failure gets up to ${mode.maxTrials} trials per side.`,
  ]
  for (const variant of input.variants) {
    lines.push('', `### ${variant.label} (\`${variant.path}\`)`, '')
    const cells = verdict.cells.filter((cell) => cell.variant === variant.id)
    // Start-state cases add a check; other cases show — in its column.
    const columns = [
      ...new Set([...mode.criticalChecks, ...cells.flatMap((c) => c.checks.map((k) => k.check))]),
    ]
    const header = [
      'Case',
      'Agent',
      ...columns.map((check) => CHECK_LABEL[check] ?? check),
      'Transcripts',
    ]
    lines.push(`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`)
    for (const cell of cells) {
      const link = input.links[cellKey(cell)] ?? {}
      const transcripts = [
        link.pr ? `[PR](${link.pr})` : '',
        link.main ? `[main](${link.main})` : '',
      ]
        .filter(Boolean)
        .join(' ')
      const extra =
        cell.inconclusive.pr + cell.inconclusive.main
          ? ` (${cell.inconclusive.pr + cell.inconclusive.main} errors)`
          : ''
      lines.push(
        `| ${ICON[cell.outcome]} ${cell.scenario}${extra} | ${agentLabel(cell.agent)} | ${columns
          .map((name) => cell.checks.find((check) => check.check === name))
          .map((check) =>
            check
              ? `${check.pr.passed}/${check.pr.completed} · ${check.main.passed}/${check.main.completed}${MARK[check.outcome]}`
              : '—',
          )
          .join(' | ')} | ${transcripts || '—'} |`,
      )
    }
  }
  if (input.prompts.lint.length) {
    lines.push(
      '',
      '### Prompt lint',
      '',
      ...input.prompts.lint.map((f) => `- ❌ \`${f.file}\` line ${f.line}: ${f.message}`),
    )
  }
  const notes = [
    ...input.prompts.unchanged.map((file) => `\`${file}\`: prompt text is identical to \`main\`.`),
    ...input.prompts.upstream.map(
      (file) => `\`${file}\`: matches clerk/skills \`main\`, which that repo's gate covers.`,
    ),
    ...input.prompts.added.map(
      (file) => `\`${file}\`: new prompt; nothing to compare against yet.`,
    ),
  ]
  if (notes.length) lines.push('', ...notes.map((note) => `- ${note}`))
  lines.push('', 'Transcripts are redacted and kept for 14 days. A new commit reruns this check.')
  return `${lines.join('\n')}\n`
}
