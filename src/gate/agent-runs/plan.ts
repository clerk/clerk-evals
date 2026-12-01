import type { Fixture } from '@/src/experiments/nextjs-prompt-ab/experiment'
import type { AgentType } from '@/src/interfaces/agent'
import {
  GATE_AGENTS,
  GATE_CONTEXTS,
  GATE_CRITICAL_CHECKS,
  GATE_FIXTURES,
  INITIAL_TRIALS,
  MAX_TRIALS,
  TRIALS_PER_SHARD,
  type SkillsContext,
} from './config'
import { sha256, type PromptVariant } from '../prompts'

export type Side = 'pr' | 'main'

/** One test case for one prompt: an agent, a starting directory, and a skills answer. */
export type Cell = { variant: string; agent: AgentType; fixture: Fixture; context: SkillsContext }

/** One matrix job: some trials of one side of one cell. */
export type Shard = Cell & { id: string; side: Side; trials: number[] }

export type TrialResult = Cell & {
  side: Side
  trial: number
  /** `inconclusive`: an infrastructure error happened twice, so the trial says nothing. */
  status: 'completed' | 'inconclusive'
  graders?: Record<string, boolean>
  error?: string
  attempts: number
  durationMs: number
  /** Transcript path relative to the shard artifact root. */
  transcript?: string
  /** Shard that produced it, for transcript links. */
  shard: string
  /** Run that produced it, so reused `main` results link to their transcripts. */
  runUrl?: string
  cliVersion?: string
}

/** Everything that must match for `main`'s results to be reused. */
export type Versions = {
  cliVersion: string
  agentVersions: Record<AgentType, string>
  models: Record<AgentType, string>
  harnessSha: string
}

/** A smoke run tests one cell with one trial per side and never adds trials. */
export type GateScope = 'full' | 'smoke'

export function planCells(variants: readonly PromptVariant[], scope: GateScope = 'full'): Cell[] {
  if (scope === 'smoke') {
    return variants.map((variant) => ({
      variant: variant.id,
      agent: 'claude-code',
      fixture: 'next16',
      context: 'skills-approved',
    }))
  }
  return variants.flatMap((variant) =>
    GATE_AGENTS.flatMap((agent) =>
      GATE_FIXTURES.flatMap((fixture) =>
        GATE_CONTEXTS.map((context) => ({ variant: variant.id, agent, fixture, context })),
      ),
    ),
  )
}

export function cellKey(cell: Cell): string {
  return `${cell.variant}:${cell.agent}:${cell.fixture}:${cell.context}`
}

export function cellLabel(cell: Omit<Cell, 'variant'>): string {
  const agent = cell.agent === 'claude-code' ? 'Claude' : 'Codex'
  const context = cell.context === 'skills-approved' ? 'skills approved' : 'skills declined'
  return `${agent} / ${cell.fixture} / ${context}`
}

/** Key for a reusable `main` result: the prompt, test case, and every version that could matter. */
export function baselineKey(cell: Cell, mainPromptHash: string, versions: Versions): string {
  return sha256(
    JSON.stringify({
      prompt: mainPromptHash,
      agent: cell.agent,
      fixture: cell.fixture,
      context: cell.context,
      agentVersion: versions.agentVersions[cell.agent],
      model: versions.models[cell.agent],
      cliVersion: versions.cliVersion,
      harnessSha: versions.harnessSha,
    }),
  ).slice(0, 32)
}

function batches(trials: readonly number[]): number[][] {
  const out: number[][] = []
  for (let index = 0; index < trials.length; index += TRIALS_PER_SHARD) {
    out.push(trials.slice(index, index + TRIALS_PER_SHARD))
  }
  return out
}

function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index)
}

function shardId(cell: Cell, side: Side, trials: readonly number[]): string {
  const agent = cell.agent === 'claude-code' ? 'claude' : 'codex'
  const context = cell.context === 'skills-approved' ? 'approved' : 'declined'
  return `${cell.variant}-${agent}-${cell.fixture}-${context}-${side}-t${trials[0]}-${trials.at(-1)}`
}

/** Shards that bring each side of each cell up to `target` trials, skipping trials already done. */
export function shardsFor(
  cells: readonly Cell[],
  target: (cell: Cell) => number,
  done: readonly Pick<TrialResult, keyof Cell | 'side' | 'trial'>[],
): Shard[] {
  const have = new Set(done.map((result) => `${cellKey(result)}:${result.side}:${result.trial}`))
  return cells.flatMap((cell) =>
    (['pr', 'main'] as const).flatMap((side) => {
      const missing = range(1, target(cell)).filter(
        (trial) => !have.has(`${cellKey(cell)}:${side}:${trial}`),
      )
      return batches(missing).map((trials) => ({
        ...cell,
        id: shardId(cell, side, trials),
        side,
        trials,
      }))
    }),
  )
}

export function initialTrials(scope: GateScope): number {
  return scope === 'smoke' ? 1 : INITIAL_TRIALS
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
 * Cells that need more trials: any critical check failed in a completed trial on either side.
 * A cell with an inconclusive trial stays inconclusive whatever else runs, so it isn't extended.
 */
export function cellsToExtend(
  cells: readonly Cell[],
  results: readonly TrialResult[],
  scope: GateScope,
): Cell[] {
  if (scope === 'smoke') return []
  return cells.filter((cell) => {
    const trials = resultsFor(results, cell)
    if (trials.some((trial) => trial.status === 'inconclusive')) return false
    return trials.some((trial) =>
      GATE_CRITICAL_CHECKS.some((check) => trial.graders?.[check] !== true),
    )
  })
}

export function extensionShards(
  cells: readonly Cell[],
  results: readonly TrialResult[],
  scope: GateScope,
): Shard[] {
  return shardsFor(cellsToExtend(cells, results, scope), () => MAX_TRIALS, results)
}
