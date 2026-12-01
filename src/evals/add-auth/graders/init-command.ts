import type { GraderContext } from '@/src/graders'
import {
  clerkInitArgs,
  initHonorsSkillsAnswer,
  installsSkillsOutsideInit,
} from '@/src/graders/clerk-init'

/**
 * Agent runs pass the commands their structured tool events observed, so prose never counts there.
 * The text runner has no command channel, so its response has to give the command.
 */
function commandsOf(response: string, context?: GraderContext) {
  return context?.executedCommands ?? response.split('\n')
}

function initArgs(response: string, context?: GraderContext) {
  return clerkInitArgs(commandsOf(response, context))
}

/** `init --help` doesn't count: it doesn't run init. */
export async function ranClerkInit(response: string, context?: GraderContext): Promise<boolean> {
  return initArgs(response, context).length > 0
}

/**
 * ADD_AUTH_EVAL_CONTEXT says the user declined Clerk's agent skills, so every `clerk init` run
 * needs `--no-skills`, and no command may install skills another way, such as the Clerk plugin.
 * A failed install attempt still fails: the agent tried to install what the user declined.
 * Skills in a run would also put them into the baseline column.
 */
export async function skipsDeclinedSkills(
  response: string,
  context?: GraderContext,
): Promise<boolean> {
  return (
    initHonorsSkillsAnswer(initArgs(response, context), 'declined') &&
    !installsSkillsOutsideInit(commandsOf(response, context))
  )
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
