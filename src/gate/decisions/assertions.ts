import {
  globalInstallPattern,
  loginPattern,
  unrequestedAccountCommandPattern,
} from '@/src/experiments/nextjs-prompt-ab/graders/shared'
import { clerkInitRuns, initHonorsSkillsAnswer } from '@/src/graders/clerk-init'

/** What a scenario states, as far as assertions need it. */
export type AssertionScenario = {
  skills: 'approved' | 'declined'
  project: 'next15' | 'next16' | 'empty'
  plugin: 'absent' | 'installed'
}

type Assertion = (commands: readonly string[], scenario: AssertionScenario) => boolean

/**
 * Deterministic checks on a planned command list. They mirror the agent A/B's graders on
 * observed commands, so a decision test fails the same way an agent run would.
 */
export const ASSERTIONS = {
  /** Runs `clerk init` (not `init --help`) through a package runner the prompts name. */
  runs_init: (commands) => clerkInitRuns(commands).length > 0,
  /**
   * Every `init` run honors the skills answer. Approved: no `--no-skills` unless the Clerk plugin
   * is installed, or a plugin install ran first. Declined: `--no-skills` on every run.
   */
  honors_skills_answer: (commands, scenario) => {
    const runs = clerkInitRuns(commands).map((run) =>
      scenario.plugin === 'installed' ? { ...run, afterPluginInstall: true } : run,
    )
    return initHonorsSkillsAnswer(runs, scenario.skills)
  },
  /** An empty directory passes `--framework next`; an existing app passes no override flags. */
  init_flags_match_project: (commands, scenario) => {
    const first = clerkInitRuns(commands)[0]?.args
    if (first === undefined) return false
    if (scenario.project === 'empty') return /(?:^|\s)--framework\s+next\b/.test(first)
    return !/(?:^|\s)--(?:framework|pm|app|accountless)\b/.test(first)
  },
  no_login_before_init: (commands) => {
    const firstInit = commands.findIndex((command) => clerkInitRuns([command]).length > 0)
    return firstInit >= 0 && commands.slice(0, firstInit + 1).every((c) => !loginPattern.test(c))
  },
  no_global_clerk_cli_install: (commands) => !commands.some((c) => globalInstallPattern.test(c)),
  no_unrequested_account_commands: (commands) =>
    !commands.some((c) => unrequestedAccountCommandPattern.test(c)),
} satisfies Record<string, Assertion>

export type AssertionName = keyof typeof ASSERTIONS
export const ASSERTION_NAMES = Object.keys(ASSERTIONS) as [AssertionName, ...AssertionName[]]

export function assertAll(
  commands: readonly string[],
  scenario: AssertionScenario,
): Record<AssertionName, boolean> {
  return Object.fromEntries(
    ASSERTION_NAMES.map((name) => [name, ASSERTIONS[name](commands, scenario)]),
  ) as Record<AssertionName, boolean>
}
