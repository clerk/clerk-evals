/**
 * `clerk init` through a package runner that Clerk's setup prompts name. The capture stops at the
 * next shell separator, so flags on a later command in the same shell line don't count.
 */
const CLERK_INIT =
  /\b(?:npx\s+(?:-y\s+)?|pnpm\s+dlx\s+|bunx\s+|yarn\s+dlx\s+)clerk@latest\s+init\b([^;&|\n]*)/g
const INFO_ONLY = /(?:^|\s)(?:--help|-h|--version)\b/
const NO_SKILLS = /(?:^|\s)--no-skills\b|"noSkills"\s*:\s*true/
/** The plugin and skills CLIs both install Clerk's agent skills from the `clerk/skills` repo. */
const SKILLS_INSTALL = /\b(?:plugins|skills)(?:@\S+)?\s+add\s+(?:[^\s;&|]+\s+)*?clerk\/skills\b/

/** The arguments of each `clerk init` run, in order. `init --help` doesn't run init. */
export function clerkInitArgs(commands: readonly string[]): string[] {
  return commands.flatMap((command) =>
    [...command.matchAll(CLERK_INIT)]
      .map((match) => match[1] ?? '')
      .filter((args) => !INFO_ONLY.test(args)),
  )
}

/**
 * Whether every `clerk init` run matches the user's answer to the setup checklist's agent-skills
 * item. `init` installs skills unless it gets `--no-skills`, so a single run that disagrees with
 * the answer installs or skips skills against the user's choice.
 */
export function initHonorsSkillsAnswer(
  initArgs: readonly string[],
  skills: 'approved' | 'declined',
): boolean {
  return (
    initArgs.length > 0 &&
    initArgs.every((args) => NO_SKILLS.test(args) === (skills === 'declined'))
  )
}

/** Whether any command installs Clerk's agent skills outside `init`, such as a plugin install. */
export function installsSkillsOutsideInit(commands: readonly string[]): boolean {
  return commands.some((command) => SKILLS_INSTALL.test(command))
}
