/**
 * `clerk init` through a package runner that Clerk's setup prompts name. The capture stops at the
 * next shell separator, so flags on a later command in the same shell line don't count.
 */
const CLERK_INIT =
  /\b(?:npx\s+(?:-y\s+)?|pnpm\s+dlx\s+|bunx\s+|yarn\s+dlx\s+)clerk@latest\s+init\b([^;&|\n]*)/g
const INFO_ONLY = /(?:^|\s)(?:--help|-h|--version)\b/
const NO_SKILLS = /(?:^|\s)--no-skills\b|"noSkills"\s*:\s*true/
/** The setup prompt's plugin fallback, `npx -y plugins add clerk/skills --yes`. */
const PLUGIN_INSTALL = /\bplugins\s+add\s+clerk\/skills\b/

export type ClerkInitRun = {
  /** Everything after `init` up to the next shell separator. */
  args: string
  /** A Clerk plugin install that didn't fail ran before this `init`. */
  afterPluginInstall: boolean
}

/**
 * Each `clerk init` run, in order. `init --help` doesn't run init. A plugin install counts only
 * when its command didn't fail; `failedCommandIndexes` holds the indexes of failed commands.
 */
export function clerkInitRuns(
  commands: readonly string[],
  failedCommandIndexes: readonly number[] = [],
): ClerkInitRun[] {
  const failed = new Set(failedCommandIndexes)
  const runs: ClerkInitRun[] = []
  let pluginInstalled = false
  commands.forEach((command, index) => {
    const plugin = command.match(PLUGIN_INSTALL)
    const pluginAt = plugin && !failed.has(index) ? (plugin.index ?? 0) : -1
    for (const match of command.matchAll(CLERK_INIT)) {
      const args = match[1] ?? ''
      if (INFO_ONLY.test(args)) continue
      const afterPluginInstall =
        pluginInstalled || (pluginAt !== -1 && pluginAt < (match.index ?? 0))
      runs.push({ args, afterPluginInstall })
    }
    if (pluginAt !== -1) pluginInstalled = true
  })
  return runs
}

/** The arguments of each `clerk init` run, in order. `init --help` doesn't run init. */
export function clerkInitArgs(commands: readonly string[]): string[] {
  return clerkInitRuns(commands).map((run) => run.args)
}

/**
 * Whether every `clerk init` run matches the user's answer to the setup checklist's agent-skills
 * item. `init` installs skills unless it gets `--no-skills`. When the user approved skills,
 * `--no-skills` is right only after the Clerk plugin, which bundles the skills, installed.
 */
export function initHonorsSkillsAnswer(
  runs: readonly ClerkInitRun[],
  skills: 'approved' | 'declined',
): boolean {
  return (
    runs.length > 0 &&
    runs.every((run) =>
      skills === 'declined'
        ? NO_SKILLS.test(run.args)
        : !NO_SKILLS.test(run.args) || run.afterPluginInstall,
    )
  )
}
