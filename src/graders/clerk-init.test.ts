import { describe, expect, test } from 'bun:test'
import { clerkInitArgs, initHonorsSkillsAnswer, installsSkillsOutsideInit } from './clerk-init'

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

describe('initHonorsSkillsAnswer', () => {
  test('fails --no-skills on any init run when the user approved skills', () => {
    expect(initHonorsSkillsAnswer([' --framework next --pm npm'], 'approved')).toBe(true)
    expect(initHonorsSkillsAnswer([' --framework next --pm npm --no-skills'], 'approved')).toBe(
      false,
    )
    expect(initHonorsSkillsAnswer(['', ' --no-skills'], 'approved')).toBe(false)
    expect(initHonorsSkillsAnswer([` --input-json '{"noSkills":true}'`], 'approved')).toBe(false)
  })

  test('requires --no-skills on every init run when the user declined skills', () => {
    expect(initHonorsSkillsAnswer([' --no-skills'], 'declined')).toBe(true)
    expect(initHonorsSkillsAnswer([' --no-skills', ' --no-skills --app app_123'], 'declined')).toBe(
      true,
    )
    expect(initHonorsSkillsAnswer(['', ' --no-skills'], 'declined')).toBe(false)
  })

  test('fails when init never ran', () => {
    expect(initHonorsSkillsAnswer([], 'approved')).toBe(false)
    expect(initHonorsSkillsAnswer([], 'declined')).toBe(false)
  })
})

describe('installsSkillsOutsideInit', () => {
  test('catches plugin and skills CLI installs of clerk/skills', () => {
    expect(installsSkillsOutsideInit(['npx -y plugins add clerk/skills --yes'])).toBe(true)
    expect(installsSkillsOutsideInit(['pnpm dlx skills@latest add -g clerk/skills'])).toBe(true)
  })

  test('ignores other commands', () => {
    expect(
      installsSkillsOutsideInit([
        'npx -y clerk@latest init --no-skills',
        'npx -y plugins add other/skills',
        'npx -y plugins list && cat clerk/skills/README.md',
      ]),
    ).toBe(false)
  })
})
