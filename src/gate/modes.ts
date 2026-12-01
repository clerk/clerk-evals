import type { AgentType } from '@/src/interfaces/agent'
import { CRITICAL_CHECKS } from '@/src/experiments/nextjs-prompt-ab/experiment'
import { CRITICAL as DECISION_CHECKS } from './fake-world/grade'

/**
 * The gate runs the same scenarios in two modes:
 *
 * - `decisions` (tier 1, the blocking gate): the real Claude Code and Codex CLIs in a fake world.
 *   Fake `npx`, `clerk`, `plugins`, and `skills` log every call, so the gate grades the agent's
 *   setup decisions in under a minute per trial without creating Clerk apps.
 * - `agent-runs` (tier 2): full runs that create real accountless apps and build the result.
 *   Nightly, on CLI releases, and by hand; not per PR. Disabled until eval apps can be tagged
 *   for cleanup.
 */
export type ModeName = 'decisions' | 'agent-runs'

export type Mode = {
  name: ModeName
  statusContext: string
  commentMarker: string
  title: string
  criticalChecks: readonly string[]
  /** Trials per side in every cell. */
  initialTrials: number
  /** Trials per side once a cell shows any critical-check failure. */
  maxTrials: number
  /** Trials one matrix job runs at the same time. */
  trialsPerShard: number
  /** How the PR and base pass counts for one critical check are judged. */
  rule: 'fisher' | 'deficit'
}

export const MODELS: Record<AgentType, string> = {
  'claude-code': 'claude-sonnet-5-5',
  codex: 'gpt-5.6-sol',
}

export const MODES: Record<ModeName, Mode> = {
  decisions: {
    name: 'decisions',
    statusContext: 'Prompt decision tests',
    commentMarker: '<!-- clerk-prompt-decision-tests -->',
    title: 'Prompt decision tests',
    criticalChecks: DECISION_CHECKS,
    initialTrials: 6,
    maxTrials: 12,
    trialsPerShard: 6,
    rule: 'fisher',
  },
  'agent-runs': {
    name: 'agent-runs',
    statusContext: 'Prompt agent runs',
    commentMarker: '<!-- clerk-prompt-agent-runs -->',
    title: 'Prompt agent runs',
    criticalChecks: CRITICAL_CHECKS,
    initialTrials: 3,
    maxTrials: 10,
    trialsPerShard: 2,
    rule: 'deficit',
  },
}

/** `deficit`: block when the PR passes at least this many fewer of `maxTrials` (rates scale). */
export const BLOCKING_DEFICIT = 2
/**
 * `fisher`: block when a one-sided Fisher exact test says the PR passes less often than the base
 * branch with p below this. With 12 trials a side, 12/12 → 8/12 blocks (p = 0.047) and so does
 * 10/12 → 4/12 (p = 0.018); 12/12 → 9/12 doesn't (p = 0.11). A flaky check that both sides
 * pass 60% of the time blocks by chance about 5% of the time.
 */
export const FISHER_ALPHA = 0.05
