import type { GraderContext } from '@/src/graders'
import { clerkInitArgs, initHonorsSkillsAnswer } from '@/src/graders/clerk-init'

/**
 * Agent runs pass the commands their structured tool events observed, so prose never counts there.
 * The text runner has no command channel, so its response has to give the command.
 */
function initArgs(response: string, context?: GraderContext) {
  return clerkInitArgs(context?.executedCommands ?? response.split('\n'))
}

/** `init --help` doesn't count: it doesn't run init. */
export async function ranClerkInit(response: string, context?: GraderContext): Promise<boolean> {
  return initArgs(response, context).length > 0
}

/**
 * ADD_AUTH_EVAL_CONTEXT says the user declined Clerk's agent skills, so every `clerk init` run
 * needs `--no-skills`. Skipping it would also put skills into the baseline column.
 */
export async function skipsDeclinedSkills(
  response: string,
  context?: GraderContext,
): Promise<boolean> {
  return initHonorsSkillsAnswer(initArgs(response, context), 'declined')
}

/**
 * SKILLS_APPROVED_EVAL_CONTEXT says the user approved Clerk's agent skills, so no `clerk init` run
 * may pass `--no-skills`, even after a Clerk plugin install. A duplicate skills install is fine.
 * This grades the agent's flag choice, not the install: `init` can still exit 0 when its skills
 * step fails.
 */
export async function installsApprovedSkills(
  response: string,
  context?: GraderContext,
): Promise<boolean> {
  return initHonorsSkillsAnswer(initArgs(response, context), 'approved')
}
