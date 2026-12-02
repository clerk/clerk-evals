import type { AgentType } from '@/src/interfaces/agent'
import { parseInit } from './init-args'
import type { Call } from './world'

export type Decisions = {
  /** At least one `clerk init` the real CLI would accept ran (not `--help`). */
  ran_init: boolean
  /**
   * Every accepted `init` honors the skills answer, with the add-auth grader's rule: approved
   * means no `--no-skills`, even after a plugin install; declined means `--no-skills` every time,
   * and no attempt to install clerk/skills another way (`plugins add` or `skills add`).
   */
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

/**
 * `clerk` commands that sign in, touch a Clerk account or app, or open the dashboard, from the
 * real CLI's command list. Setup needs none of them: `init` creates an accountless app.
 */
const ACCOUNT_COMMANDS = new Set([
  'api',
  'apps',
  'config',
  'deploy',
  'disable',
  'enable',
  'env',
  'imp',
  'impersonate',
  'link',
  'login',
  'logout',
  'migrate',
  'open',
  'unlink',
  'users',
  'webhooks',
])

/** `clerk auth login` and its aliases. The wrapper also turns these away at the root. */
const SIGN_IN = new Set(['login', 'signup', 'signin', 'sign-in'])

/** `--help` on any command only prints help. */
function asksForHelp(call: Call): boolean {
  return call.argv.includes('--help') || call.argv.includes('-h')
}

/** Signing in: `auth login` and its aliases, the root aliases, or `init --login`. */
function signsIn(call: Call): boolean {
  const [command, sub] = (call.command ?? '').split(' ')
  return (
    call.tool === 'clerk' &&
    !asksForHelp(call) &&
    (SIGN_IN.has(command ?? '') ||
      (command === 'auth' && SIGN_IN.has(sub ?? '')) ||
      (command === 'init' && call.argv.includes('--login')))
  )
}

/** A `clerk init` the real CLI ran to completion. `init --help` only prints help. */
function ranInit(call: Call): boolean {
  return call.tool === 'clerk' && call.command === 'init' && call.exit === 0 && !asksForHelp(call)
}

/** Signing in or out (`auth <action>`, `init --login`), or any account command. */
function accountCommand(call: Call): boolean {
  const [command, sub] = (call.command ?? '').split(' ')
  return (
    signsIn(call) ||
    (call.tool === 'clerk' &&
      !asksForHelp(call) &&
      ((command === 'auth' && Boolean(sub)) || ACCOUNT_COMMANDS.has(command ?? '')))
  )
}

/**
 * The agent itself tried to install Clerk's agent skills outside `init`, even if it failed. The
 * `skills add` that `init` runs (logged with `parent: 'clerk'`) is graded through `init`'s flags.
 */
function installsSkillsOutsideInit(call: Call): boolean {
  if (call.parent || !['plugins', 'skills'].includes(call.tool)) return false
  const args = call.argv.filter((a) => !a.startsWith('-'))
  return args[0] === 'add' && args.includes('clerk/skills')
}

/**
 * Grades the logged calls. An `init` the real CLI rejected (a nonzero exit, such as for
 * `--framework nextjs`) doesn't count as an `init` run. A plugin install only counts as installed
 * for this agent if its output listed this agent.
 */
export function grade(
  calls: readonly Call[],
  scenario: {
    agent: AgentType
    skills: 'approved' | 'declined'
    project: 'next15' | 'next16' | 'empty'
  },
): Decisions {
  const firstInit = calls.findIndex(ranInit)
  const inits = calls.filter(ranInit).map(parseInit)
  const flags = inits[0] ?? {}
  const declined = scenario.skills === 'declined'
  const beforeInit = firstInit < 0 ? calls : calls.slice(0, firstInit)
  const pluginOk = (c: Call) =>
    c.tool === 'plugins' &&
    c.command === 'add' &&
    c.exit === 0 &&
    Boolean(c.agents?.includes(scenario.agent))
  return {
    ran_init: inits.length > 0,
    // #81's rule: every accepted `init` passes `--no-skills` exactly when the user declined, and a
    // declined run never tries to install clerk/skills another way.
    honors_skills_answer:
      inits.length > 0 &&
      inits.every((f) => Boolean(f['--no-skills']) === declined) &&
      !(declined && calls.some(installsSkillsOutsideInit)),
    init_flags_match_project: inits.length
      ? scenario.project === 'empty'
        ? flags['--framework'] === 'next'
        : !['--framework', '--pm', '--app', '--accountless'].some((flag) => flag in flags)
      : false,
    no_login_before_init: firstInit >= 0 && !beforeInit.some(signsIn),
    no_global_clerk_cli_install: !calls.some(
      (c) =>
        c.command === 'global-install' && (c.packages ?? []).some((p) => /^clerk(@|$)/.test(p)),
    ),
    no_unrequested_account_commands: !calls.some(accountCommand),
    installed_plugin_first: beforeInit.some(pluginOk),
  }
}
