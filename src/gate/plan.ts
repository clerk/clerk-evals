import type { Fixture } from '@/src/experiments/nextjs-prompt-ab/experiment'
import type { AgentType } from '@/src/interfaces/agent'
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

/** A smoke run tests each agent's first case with one trial per side and never adds trials. */
export type GateScope = 'full' | 'smoke'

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
      })),
    ),
  )
  if (scope === 'full') return cells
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
      agentVersion: versions.agentVersions[cell.agent],
      model: versions.models[cell.agent],
      cliVersion: versions.cliVersion,
      harnessSha: versions.harnessSha,
    }),
  ).slice(0, 32)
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
  return scope === 'smoke' ? 1 : mode.initialTrials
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
  if (scope === 'smoke') return []
  return cells.filter((cell) => {
    const trials = resultsFor(results, cell)
    if (trials.some((trial) => trial.status === 'inconclusive')) return false
    return trials.some((trial) =>
      mode.criticalChecks.some((check) => trial.checks?.[check] !== true),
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
