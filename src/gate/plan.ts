import type { Fixture } from '@/src/experiments/nextjs-prompt-ab/experiment'
import type { AgentType } from '@/src/interfaces/agent'
import { criticalFor } from './fake-world/grade'
import type { StartState } from './fake-world/start-state'
import type { Mode } from './modes'
import { sha256, type PromptVariant } from './prompts'
import type { ScenarioFile } from './scenarios'

export type Side = 'pr' | 'main'

/** One test case for one changed prompt: a scenario run by one agent. */
export type Cell = {
  variant: string
  scenario: string
  agent: AgentType
  fixture: Fixture
  skills: 'approved' | 'declined'
  /** Set only for a start state other than `none`, so `none` cells keep their keys. */
  start?: Exclude<StartState, 'none'>
}

/** The critical checks for a cell: the mode's, plus its start state's in the decision tests. */
export function criticalChecksFor(
  mode: Mode,
  cell: Pick<Cell, 'start' | 'skills'>,
): readonly string[] {
  return mode.name === 'decisions' ? criticalFor(cell.start, cell.skills) : mode.criticalChecks
}

/** A cell's start state as a key field, absent for `none` so existing keys don't change. */
function startField(cell: Pick<Cell, 'start'>): { start?: string } {
  return cell.start ? { start: cell.start } : {}
}

/** One matrix job: some trials of one side of one cell. */
export type Shard = Cell & { id: string; side: Side; trials: number[] }

export type TrialResult = Cell & {
  side: Side
  trial: number
  /** `inconclusive`: an infrastructure error happened twice, so the trial says nothing. */
  status: 'completed' | 'inconclusive'
  checks?: Record<string, boolean>
  error?: string
  attempts: number
  durationMs: number
  tokens?: number
  /** Transcript path relative to the shard artifact root. */
  transcript?: string
  shard: string
  /** Run that produced it, so reused base results link to their transcripts. */
  runUrl?: string
  cliVersion?: string
}

/** Everything that must match for the base branch's results to be reused. */
export type Versions = {
  cliVersion: string
  agentVersions: Record<AgentType, string>
  models: Record<AgentType, string>
  harnessSha: string
}

/**
 * `full`: a PR. `smoke`: each agent's first case, one trial per side, no extra trials.
 * `nightly`: the base branch's prompt alone, at the maximum trial count, against the previous
 * nightly run's results, to catch drift from agent or CLI upgrades that no PR caused.
 */
export type GateScope = 'full' | 'smoke' | 'nightly'

export function planCells(
  variants: readonly PromptVariant[],
  scenarios: ScenarioFile,
  scope: GateScope = 'full',
): Cell[] {
  const cells = variants.flatMap((variant) =>
    scenarios.suites[variant.suite]!.scenarios.flatMap((scenario) =>
      scenario.agents.map((agent) => ({
        variant: variant.id,
        scenario: scenario.id,
        agent,
        fixture: scenario.project,
        skills: scenario.skills,
        ...(scenario.start && scenario.start !== 'none' ? { start: scenario.start } : {}),
      })),
    ),
  )
  if (scope !== 'smoke') return cells
  return cells.filter(
    (cell, index) => cells.findIndex((other) => other.agent === cell.agent) === index,
  )
}

export function cellKey(cell: Cell): string {
  return `${cell.variant}:${cell.scenario}:${cell.agent}`
}

export function agentLabel(agent: AgentType): string {
  return agent === 'claude-code' ? 'Claude' : 'Codex'
}

/** Key for a reusable base result: the mode, prompt, scenario, and every version that matters. */
export function baselineKey(
  mode: Mode,
  cell: Cell,
  mainPromptHash: string,
  versions: Versions,
): string {
  return sha256(
    JSON.stringify({
      mode: mode.name,
      prompt: mainPromptHash,
      agent: cell.agent,
      fixture: cell.fixture,
      skills: cell.skills,
      ...startField(cell),
      agentVersion: versions.agentVersions[cell.agent],
      model: versions.models[cell.agent],
      cliVersion: versions.cliVersion,
      harnessSha: versions.harnessSha,
    }),
  ).slice(0, 32)
}

/** Stored results of a case, keyed for reuse. `fingerprint` is what produced a nightly run's results. */
export type Baseline = { key: string; fingerprint?: string; results: TrialResult[] }

/**
 * Splits a nightly run's cases into those to run and those to carry forward. A case whose last
 * nightly results came from the same prompt, agent, model, CLI, and harness has nothing new to
 * test, so it keeps those results instead of spending trials on them.
 */
export function splitNightlyCells(
  cells: readonly Cell[],
  baselines: ReadonlyMap<string, Baseline>,
  keyOf: (cell: Cell) => string,
  fingerprintOf: (cell: Cell) => string,
): { run: Cell[]; carried: Baseline[] } {
  const run: Cell[] = []
  const carried: Baseline[] = []
  for (const cell of cells) {
    const baseline = baselines.get(keyOf(cell))
    if (baseline?.fingerprint && baseline.fingerprint === fingerprintOf(cell))
      carried.push(baseline)
    else run.push(cell)
  }
  return { run, carried }
}

/**
 * Key for the previous nightly run's results of a case. It ignores versions and prompt text on
 * purpose: the nightly run compares today's agents and CLI against yesterday's.
 */
export function nightlyKey(mode: Mode, cell: Cell, promptPath: string): string {
  return sha256(
    JSON.stringify({
      nightly: mode.name,
      prompt: promptPath,
      agent: cell.agent,
      fixture: cell.fixture,
      skills: cell.skills,
      ...startField(cell),
    }),
  ).slice(0, 32)
}

/**
 * Key for a finished PR verdict: everything the verdict depends on. A commit that changes none of
 * it, such as an edit outside the covered prompts, reuses the verdict without running trials.
 */
export function verdictKey(input: {
  mode: Mode
  variants: readonly { path: string; pr: { sha256: string }; main: { sha256: string } }[]
  scenarioFile: string
  lint: readonly unknown[]
  versions: Versions
}): string {
  return sha256(
    JSON.stringify({
      gate: input.mode.name,
      prompts: input.variants.map((v) => [v.path, v.pr.sha256, v.main.sha256]),
      scenarios: sha256(input.scenarioFile),
      lint: input.lint,
      versions: input.versions,
    }),
  ).slice(0, 40)
}

function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index)
}

/** Shards that bring each side of each cell up to `target` trials, skipping trials already done. */
export function shardsFor(
  mode: Mode,
  cells: readonly Cell[],
  target: (cell: Cell) => number,
  done: readonly Pick<TrialResult, keyof Cell | 'side' | 'trial'>[],
): Shard[] {
  const have = new Set(done.map((result) => `${cellKey(result)}:${result.side}:${result.trial}`))
  return cells.flatMap((cell, index) =>
    (['pr', 'main'] as const).flatMap((side) => {
      const missing = range(1, target(cell)).filter(
        (trial) => !have.has(`${cellKey(cell)}:${side}:${trial}`),
      )
      const shards: Shard[] = []
      for (let i = 0; i < missing.length; i += mode.trialsPerShard) {
        const trials = missing.slice(i, i + mode.trialsPerShard)
        const id = `${cell.variant}-${index}-${cell.scenario}-${agentLabel(cell.agent).toLowerCase()}-${side}-t${trials[0]}-${trials.at(-1)}`
        shards.push({ ...cell, id, side, trials })
      }
      return shards
    }),
  )
}

export function initialTrials(mode: Mode, scope: GateScope): number {
  if (scope === 'smoke') return 1
  return scope === 'nightly' ? mode.maxTrials : mode.initialTrials
}

export function resultsFor(
  results: readonly TrialResult[],
  cell: Cell,
  side?: Side,
): TrialResult[] {
  return results.filter(
    (result) => cellKey(result) === cellKey(cell) && (side === undefined || result.side === side),
  )
}

/**
 * Cells that need more trials: a critical check failed in a completed trial on either side.
 * A cell with an inconclusive trial stays inconclusive whatever else runs, so it isn't extended.
 */
export function cellsToExtend(
  mode: Mode,
  cells: readonly Cell[],
  results: readonly TrialResult[],
  scope: GateScope,
): Cell[] {
  if (scope !== 'full') return []
  return cells.filter((cell) => {
    const trials = resultsFor(results, cell)
    if (trials.some((trial) => trial.status === 'inconclusive')) return false
    return trials.some((trial) =>
      criticalChecksFor(mode, cell).some((check) => trial.checks?.[check] !== true),
    )
  })
}

export function extensionShards(
  mode: Mode,
  cells: readonly Cell[],
  results: readonly TrialResult[],
  scope: GateScope,
): Shard[] {
  return shardsFor(mode, cellsToExtend(mode, cells, results, scope), () => mode.maxTrials, results)
}
