import type { GraderContext } from '@/src/graders'
import { clerkInitRuns, initHonorsSkillsAnswer } from '@/src/graders/clerk-init'

const CLERK_INIT = /\bnpx\s+(?:-y\s+)?clerk@latest\s+init\b/

/**
 * Agent runs pass the commands their structured tool events observed, so prose never counts there.
 * The text runner has no command channel, so its response has to give the command.
 */
export async function ranClerkInit(response: string, context?: GraderContext): Promise<boolean> {
  const commands = context?.executedCommands
  return commands ? commands.some((command) => CLERK_INIT.test(command)) : CLERK_INIT.test(response)
}

function initRuns(response: string, context?: GraderContext) {
  return clerkInitRuns(
    context?.executedCommands ?? response.split('\n'),
    context?.failedCommandIndexes,
  )
}

/**
 * ADD_AUTH_EVAL_CONTEXT says the user declined Clerk's agent skills, so every `clerk init` run
 * needs `--no-skills`. Skipping it would also put skills into the baseline column.
 */
export async function skipsDeclinedSkills(
  response: string,
  context?: GraderContext,
): Promise<boolean> {
  return initHonorsSkillsAnswer(initRuns(response, context), 'declined')
}

/**
 * SKILLS_APPROVED_EVAL_CONTEXT says the user approved Clerk's agent skills, so a `clerk init` run
 * may pass `--no-skills` only after the Clerk plugin, which bundles them, installed.
 */
export async function installsApprovedSkills(
  response: string,
  context?: GraderContext,
): Promise<boolean> {
  return initHonorsSkillsAnswer(initRuns(response, context), 'approved')
}
