import { describe, expect, test } from 'bun:test'
import { clerkInitArgs, clerkInitRuns, initHonorsSkillsAnswer } from './clerk-init'

const PLUGIN = 'npx -y plugins add clerk/skills --yes'
const runs = (...args: string[]) => args.map((a) => ({ args: a, afterPluginInstall: false }))

describe('clerkInitArgs', () => {
  test('returns the arguments of each init run, not the rest of the shell command', () => {
    expect(
      clerkInitArgs([
        'ls',
        '/bin/zsh -lc "sed -n \'1,240p\' app/layout.tsx && npx -y clerk@latest init --no-skills"',
        'cd app && pnpm dlx clerk@latest init --framework next 2>&1 | tail -60',
        'npx -y clerk@latest init && npx -y clerk@latest enable billing --no-skills',
      ]).map((args) => args.trim()),
    ).toEqual(['--no-skills"', '--framework next 2>', ''])
  })

  test('ignores help and version invocations, which do not run init', () => {
    expect(
      clerkInitArgs([
        "/bin/zsh -lc 'npx -y clerk@latest init --help'",
        'bunx clerk@latest init -h',
        'npx clerk@latest init',
      ]),
    ).toEqual([''])
  })
})

describe('clerkInitRuns', () => {
  test('marks init runs that follow a Clerk plugin install', () => {
    expect(
      clerkInitRuns([
        'npx -y clerk@latest init',
        PLUGIN,
        'npx -y clerk@latest init --no-skills',
      ]).map((run) => run.afterPluginInstall),
    ).toEqual([false, true])
  })

  test('counts a plugin install earlier in the same shell line, not a later one', () => {
    expect(
      clerkInitRuns([`${PLUGIN} && npx -y clerk@latest init --no-skills`])[0]?.afterPluginInstall,
    ).toBe(true)
    expect(
      clerkInitRuns([`npx -y clerk@latest init --no-skills && ${PLUGIN}`])[0]?.afterPluginInstall,
    ).toBe(false)
  })

  test('does not count a plugin install that failed', () => {
    expect(
      clerkInitRuns([PLUGIN, 'npx -y clerk@latest init --no-skills'], [0])[0]?.afterPluginInstall,
    ).toBe(false)
    expect(
      clerkInitRuns([PLUGIN, PLUGIN, 'npx -y clerk@latest init --no-skills'], [0])[0]
        ?.afterPluginInstall,
    ).toBe(true)
  })
})

describe('initHonorsSkillsAnswer', () => {
  test('fails --no-skills on any init run when the user approved skills', () => {
    expect(initHonorsSkillsAnswer(runs(' --framework next --pm npm'), 'approved')).toBe(true)
    expect(initHonorsSkillsAnswer(runs(' --framework next --pm npm --no-skills'), 'approved')).toBe(
      false,
    )
    expect(initHonorsSkillsAnswer(runs('', ' --no-skills'), 'approved')).toBe(false)
    expect(initHonorsSkillsAnswer(runs(` --input-json '{"noSkills":true}'`), 'approved')).toBe(
      false,
    )
  })

  test('accepts --no-skills after the Clerk plugin installed the approved skills', () => {
    expect(
      initHonorsSkillsAnswer(
        clerkInitRuns([PLUGIN, 'npx -y clerk@latest init --no-skills']),
        'approved',
      ),
    ).toBe(true)
    expect(
      initHonorsSkillsAnswer(
        clerkInitRuns([PLUGIN, 'npx -y clerk@latest init --no-skills'], [0]),
        'approved',
      ),
    ).toBe(false)
  })

  test('requires --no-skills on every init run when the user declined skills', () => {
    expect(initHonorsSkillsAnswer(runs(' --no-skills'), 'declined')).toBe(true)
    expect(
      initHonorsSkillsAnswer(runs(' --no-skills', ' --no-skills --app app_123'), 'declined'),
    ).toBe(true)
    expect(initHonorsSkillsAnswer(runs('', ' --no-skills'), 'declined')).toBe(false)
  })

  test('fails when init never ran', () => {
    expect(initHonorsSkillsAnswer([], 'approved')).toBe(false)
    expect(initHonorsSkillsAnswer([], 'declined')).toBe(false)
  })
})
