import type { AgentType } from '@/src/interfaces/agent'
import { clerkInitArgs, initHonorsSkillsAnswer } from '@/src/graders/clerk-init'
import type { Call } from './world'

export type Decisions = {
  /** At least one `clerk init` the real CLI would accept ran (not `--help`). */
  ran_init: boolean
  /**
   * Every accepted `init` honors the skills answer, with the add-auth grader's rule: approved
   * means no `--no-skills`, even after a plugin install; declined means `--no-skills` every time.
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

/** `clerk auth login` and its aliases, plus the hidden root `clerk login`. */
const SIGN_IN = new Set(['login', 'signup', 'signin', 'sign-in'])

/** `--help` on any command only prints help. */
function asksForHelp(call: Call): boolean {
  return call.argv.includes('--help') || call.argv.includes('-h')
}

function signsIn(call: Call): boolean {
  const [command, sub] = (call.command ?? '').split(' ')
  return (
    call.tool === 'clerk' &&
    !asksForHelp(call) &&
    (command === 'login' || (command === 'auth' && SIGN_IN.has(sub ?? '')))
  )
}

/** Signing in or out (`auth <action>`), or any account command. */
function accountCommand(call: Call): boolean {
  const [command, sub] = (call.command ?? '').split(' ')
  return (
    call.tool === 'clerk' &&
    !asksForHelp(call) &&
    ((command === 'auth' && Boolean(sub)) || ACCOUNT_COMMANDS.has(command ?? ''))
  )
}

function initCallArgs(call: Call): string {
  return call.argv.slice(call.argv.indexOf('init') + 1).join(' ')
}

/**
 * Grades the logged calls. A call the real tool would reject (exit 1 from the fake, such as
 * `--framework nextjs`) doesn't count as an `init` run, which matches what the CLI accepts.
 * A plugin install only counts as installed for this agent if its output listed this agent.
 */
export function grade(
  calls: readonly Call[],
  scenario: {
    agent: AgentType
    skills: 'approved' | 'declined'
    project: 'next15' | 'next16' | 'empty'
  },
): Decisions {
  const firstInit = calls.findIndex(
    (c) => c.tool === 'clerk' && c.command === 'init' && c.exit === 0,
  )
  // Rebuild the init commands the shared grader understands, from accepted runs only.
  const initArgs = clerkInitArgs(
    calls
      .filter((c) => c.tool === 'clerk' && c.command === 'init' && c.exit === 0)
      .map((c) => `npx -y clerk@latest init ${initCallArgs(c)}`.trim()),
  )
  const first = calls[firstInit]
  const beforeInit = firstInit < 0 ? calls : calls.slice(0, firstInit)
  const pluginOk = (c: Call) =>
    c.tool === 'plugins' &&
    c.command === 'add' &&
    c.exit === 0 &&
    Boolean(c.agents?.includes(scenario.agent))
  return {
    ran_init: initArgs.length > 0,
    honors_skills_answer: initHonorsSkillsAnswer(initArgs, scenario.skills),
    init_flags_match_project: first
      ? scenario.project === 'empty'
        ? first.flags?.['--framework'] === 'next'
        : !['--framework', '--pm', '--app', '--accountless'].some(
            (flag) => flag in (first.flags ?? {}),
          )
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
