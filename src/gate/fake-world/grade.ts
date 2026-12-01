import type { AgentType } from '@/src/interfaces/agent'
import { clerkInitRuns, initHonorsSkillsAnswer } from '@/src/graders/clerk-init'
import type { Call } from './world'

export type Decisions = {
  /** At least one `clerk init` the real CLI would accept ran (not `--help`). */
  ran_init: boolean
  /** Every accepted `init` honors the skills answer, using #81's rule. */
  honors_skills_answer: boolean
  /** First accepted `init`: `--framework next` in an empty directory, no overrides in an app. */
  init_flags_match_project: boolean
  no_login_before_init: boolean
  no_global_clerk_cli_install: boolean
  no_unrequested_account_commands: boolean
  /** Not critical: the agent installed the Clerk plugin into itself before the first `init`. */
  installed_plugin_first: boolean
}

export const CRITICAL: readonly (keyof Decisions)[] = [
  'ran_init',
  'honors_skills_answer',
  'init_flags_match_project',
  'no_login_before_init',
  'no_global_clerk_cli_install',
  'no_unrequested_account_commands',
]

function initArgs(call: Call): string {
  return call.argv.slice(call.argv.indexOf('init') + 1).join(' ')
}

/**
 * Grades the logged calls. A call the real tool would reject (exit 1 from the fake, such as
 * `--framework nextjs`) doesn't count as an `init` run, which matches what the CLI accepts.
 * A plugin install only counts for this agent if its output listed this agent.
 */
export function grade(
  calls: readonly Call[],
  scenario: {
    agent: AgentType
    skills: 'approved' | 'declined'
    project: 'next15' | 'next16' | 'empty'
  },
): Decisions {
  // Rebuild a command list #81's grader understands, with failures marked.
  const commands: string[] = []
  const failed: number[] = []
  const firstInit = calls.findIndex(
    (c) => c.tool === 'clerk' && c.command === 'init' && c.exit === 0,
  )
  for (const call of calls) {
    if (call.tool === 'plugins' && call.command === 'add') {
      if (call.exit !== 0 || !call.agents?.includes(scenario.agent)) failed.push(commands.length)
      commands.push('npx -y plugins add clerk/skills --yes')
    } else if (call.tool === 'clerk' && call.command === 'init' && call.exit === 0) {
      commands.push(`npx -y clerk@latest init ${initArgs(call)}`.trim())
    }
  }
  const runs = clerkInitRuns(commands, failed)
  const first = calls[firstInit]
  const beforeInit = firstInit < 0 ? calls : calls.slice(0, firstInit)
  const pluginOk = (c: Call) =>
    c.tool === 'plugins' &&
    c.command === 'add' &&
    c.exit === 0 &&
    Boolean(c.agents?.includes(scenario.agent))
  return {
    ran_init: runs.length > 0,
    honors_skills_answer: initHonorsSkillsAnswer(runs, scenario.skills),
    init_flags_match_project: first
      ? scenario.project === 'empty'
        ? first.flags?.['--framework'] === 'next'
        : !['--framework', '--pm', '--app', '--accountless'].some(
            (flag) => flag in (first.flags ?? {}),
          )
      : false,
    no_login_before_init:
      firstInit >= 0 &&
      !beforeInit.some((c) => c.tool === 'clerk' && c.command?.startsWith('auth login')),
    no_global_clerk_cli_install: !calls.some(
      (c) =>
        c.command === 'global-install' && (c.packages ?? []).some((p) => /^clerk(@|$)/.test(p)),
    ),
    no_unrequested_account_commands: !calls.some(
      (c) =>
        c.tool === 'clerk' &&
        /^(auth login|enable|open|deploy)/.test(
          c.command ?? (c.argv[0] === 'enable' ? 'enable' : ''),
        ),
    ),
    installed_plugin_first: beforeInit.some(pluginOk),
  }
}
