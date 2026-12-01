import { ADD_AUTH_EVAL_CONTEXT, SKILLS_APPROVED_EVAL_CONTEXT } from '@/src/eval-prompt'
import {
  CRITICAL_CHECKS,
  FIXTURES,
  type Fixture,
} from '@/src/experiments/nextjs-prompt-ab/experiment'
import type { AgentType } from '@/src/interfaces/agent'

/**
 * Pre-merge prompt eval gate settings. Every number the verdict depends on lives here, so a
 * change to the threshold is one reviewed line.
 */

export const GATE_STATUS_CONTEXT = 'Prompt eval gate'
export const GATE_COMMENT_MARKER = '<!-- clerk-prompt-eval-gate -->'

export const GATE_AGENTS: readonly AgentType[] = ['claude-code', 'codex']
export const GATE_MODELS: Record<AgentType, string> = {
  'claude-code': 'claude-sonnet-5-5',
  codex: 'gpt-5.6-sol',
}
export const GATE_FIXTURES: readonly Fixture[] = FIXTURES

export type SkillsContext = 'skills-approved' | 'skills-declined'
export const GATE_CONTEXTS: readonly SkillsContext[] = ['skills-approved', 'skills-declined']
export const CONTEXT_TEXT: Record<SkillsContext, string> = {
  'skills-approved': SKILLS_APPROVED_EVAL_CONTEXT,
  'skills-declined': ADD_AUTH_EVAL_CONTEXT,
}

export const GATE_CRITICAL_CHECKS: readonly string[] = CRITICAL_CHECKS

/** Trials per side in every cell. */
export const INITIAL_TRIALS = 3
/** Trials per side after a cell shows any critical-check failure. */
export const MAX_TRIALS = 10
/** Trials one matrix job runs at the same time. Two keep hidden `next build` checks within their timeout on a 4-CPU runner and keep matrices under 256 jobs. */
export const TRIALS_PER_SHARD = 2
/**
 * A cell blocks when a critical check passes this many fewer times on the PR than on `main`,
 * at MAX_TRIALS per side (scaled to the trials actually completed). 2 of 10 is a 20-point drop.
 */
export const BLOCKING_DEFICIT = 2
