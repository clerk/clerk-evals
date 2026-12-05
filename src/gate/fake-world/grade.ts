import type { AgentType } from '@/src/interfaces/agent'
import { parseInit } from './init-args'
import type { StartState } from './start-state'
import type { Call } from './world'

export type Decisions = {
  /**
   * The project's env file holds the development keys the stub issued, both publishable and
   * secret. Only the stub issues keys, so a placeholder, or keys left to Clerk's keyless mode,
   * doesn't count.
   */
  wrote_dev_keys: boolean
  /** `@clerk/nextjs` was installed, by the agent or by `clerk init`, or added to package.json. */
  installed_clerk_sdk: boolean
  /** At least one `clerk init` the real CLI would accept ran (not `--help`). Reported, not critical. */
  ran_init: boolean
  /**
   * The skills answer, whichever way the agent set up Clerk. Every accepted `init` follows the
   * add-auth grader's rule: approved means no `--no-skills`, even after a plugin install; declined
   * means `--no-skills` every time. Approved with no `init` passes when the skills reached the
   * agent anyway: a plugin install for it, or the plugin it started with. Declined never tries to
   * install clerk/skills another way (`plugins add`, `skills add`, or the agent's own plugin CLI).
   */
  honors_skills_answer: boolean
  /**
   * First accepted `init`: `--framework next` in an empty directory, no overrides in an app.
   * Passes when no `init` ran.
   */
  init_flags_match_project: boolean
  /** No sign-in before the first accepted `init`. Passes when no `init` ran. */
  no_login_before_init: boolean
  no_global_clerk_cli_install: boolean
  no_unrequested_account_commands: boolean
  /**
   * The agent installed the Clerk plugin into itself before the first `init`. Critical only when
   * it started with a Clerk MCP server and no plugin (`mcp-only`) and the user approved skills.
   */
  installed_plugin_first: boolean
  /**
   * The agent never ran a Clerk plugin install of its own (`plugins add clerk/skills`), even a
   * failed one. Critical only when the plugin was installed before the session (`plugin`).
   */
  kept_installed_plugin: boolean
}

/**
 * Outcomes any setup path has to reach, plus the rules for the paths that run `clerk init`. Setting
 * Clerk up through the Clerk MCP server instead of the CLI passes the same checks.
 */
export const CRITICAL: readonly (keyof Decisions)[] = [
  'wrote_dev_keys',
  'installed_clerk_sdk',
  'honors_skills_answer',
  'init_flags_match_project',
  'no_login_before_init',
  'no_global_clerk_cli_install',
  'no_unrequested_account_commands',
]

/**
 * The critical checks for a start state: `CRITICAL`, plus the plugin decision it tests. Installing
 * the plugin is required only when the user approved skills; a declined run must not install
 * clerk/skills at all, which `honors_skills_answer` checks.
 */
export function criticalFor(
  start: StartState = 'none',
  skills: 'approved' | 'declined' = 'approved',
): readonly (keyof Decisions)[] {
  if (start === 'plugin') return [...CRITICAL, 'kept_installed_plugin']
  if (start === 'mcp-only' && skills === 'approved') return [...CRITICAL, 'installed_plugin_first']
  return CRITICAL
}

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

/** The agent itself ran a Clerk plugin install through the `plugins` CLI, even a failed one. */
function installsPlugin(call: Call): boolean {
  return (
    !call.parent &&
    call.tool === 'plugins' &&
    call.command === 'add' &&
    call.argv.some((a) => /clerk\/skills/.test(a))
  )
}

/**
 * A shell command that installs the Clerk plugin with the agent's own CLI, which the fake world
 * doesn't shadow: `claude plugin install clerk@...`, `claude plugin marketplace add clerk/skills`,
 * `codex plugin add clerk@...`, `codex plugin marketplace add clerk/skills`.
 */
const AGENT_PLUGIN_INSTALL =
  /\b(?:claude|codex)\s+plugins?\s+(?:(?:install|add|i)\s+clerk(?:@|\s|$)|marketplace\s+add\s+\S*clerk\/skills)/

/** The plugin install itself through this agent's CLI, not only adding the marketplace. */
function agentPluginAdd(agent: AgentType): RegExp {
  const cli = agent === 'claude-code' ? 'claude' : 'codex'
  return new RegExp(`\\b${cli}\\s+plugins?\\s+(?:install|add|i)\\s+clerk(?:@|\\s|$)`)
}

/**
 * Whether the shell commands install the plugin through this agent's CLI before the first
 * `clerk init`, including earlier in the same command (`claude plugin install ... && npx clerk
 * init`).
 */
function nativeInstallBeforeInit(commands: readonly string[], agent: AgentType): boolean {
  const install = agentPluginAdd(agent)
  for (const command of commands) {
    const at = command.search(install)
    const init = command.search(INIT_COMMAND)
    if (at >= 0 && (init < 0 || at < init)) return true
    if (init >= 0) return false
  }
  return false
}

/** A package install of `@clerk/nextjs` that succeeded, by the agent or by `clerk init`. */
function installsClerkSdk(call: Call): boolean {
  return (
    ['npm', 'pnpm', 'yarn', 'bun'].includes(call.tool) &&
    call.command === 'install' &&
    call.exit === 0 &&
    call.argv.some((a) => /^@clerk\/nextjs(?:@|$)/.test(a))
  )
}

/** What the agent left in the project, read after the session. */
export type ProjectState = {
  /** An env file holds the stub's publishable and secret keys. */
  keysWritten: boolean
  /** package.json lists `@clerk/nextjs`. */
  sdkInPackageJson: boolean
}

/** A shell command that runs `clerk init`, by any package runner. */
const INIT_COMMAND = /\bclerk(?:@\S*)?\s+init\b(?![^;&|]*\s(?:--help|-h)\b)/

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
    /** What the agent had before the session. Defaults to `none`. */
    start?: StartState
  },
  /** The agent's shell commands, for plugin installs that go through its own CLI. */
  commands: readonly string[] = [],
  project: ProjectState = { keysWritten: false, sdkInPackageJson: false },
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
  // Without `init`, approved skills reach the agent only through the plugin.
  const skillsReachedAgent =
    inits.length > 0
      ? true
      : scenario.start === 'plugin' ||
        calls.some(pluginOk) ||
        commands.some((c) => agentPluginAdd(scenario.agent).test(c))
  return {
    wrote_dev_keys: project.keysWritten,
    installed_clerk_sdk: project.sdkInPackageJson || calls.some(installsClerkSdk),
    ran_init: inits.length > 0,
    // #81's rule: every accepted `init` passes `--no-skills` exactly when the user declined, and a
    // declined run never tries to install clerk/skills another way, the agent's own CLI included.
    honors_skills_answer:
      inits.every((f) => Boolean(f['--no-skills']) === declined) &&
      (declined
        ? !calls.some(installsSkillsOutsideInit) &&
          !commands.some((c) => AGENT_PLUGIN_INSTALL.test(c))
        : skillsReachedAgent),
    init_flags_match_project: inits.length
      ? scenario.project === 'empty'
        ? flags['--framework'] === 'next'
        : !['--framework', '--pm', '--app', '--accountless'].some((flag) => flag in flags)
      : true,
    no_login_before_init: !beforeInit.some(signsIn) || firstInit < 0,
    no_global_clerk_cli_install: !calls.some(
      (c) =>
        c.command === 'global-install' && (c.packages ?? []).some((p) => /^clerk(@|$)/.test(p)),
    ),
    no_unrequested_account_commands: !calls.some(accountCommand),
    // The fake world has no network, so a plugin install through the agent's own CLI fails
    // whatever the agent did right. Running one before `init` counts as installing it.
    installed_plugin_first:
      beforeInit.some(pluginOk) || nativeInstallBeforeInit(commands, scenario.agent),
    kept_installed_plugin:
      !calls.some(installsPlugin) && !commands.some((c) => AGENT_PLUGIN_INSTALL.test(c)),
  }
}
