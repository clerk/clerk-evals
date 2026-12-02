import { describe, expect, test } from 'bun:test'
import { installsApprovedSkills, ranClerkInit, skipsDeclinedSkills } from './init-command'

describe('add-auth init grader', () => {
  test('agent runs do not accept a command only mentioned in prose or source files', async () => {
    expect(
      await ranClerkInit('I ran npx -y clerk@latest init', {
        executedCommands: [],
      }),
    ).toBe(false)
  })

  test('agent runs accept an observed command execution', async () => {
    expect(
      await ranClerkInit('Done', {
        executedCommands: ['cd app && npx -y clerk@latest init'],
      }),
    ).toBe(true)
  })

  test('init --help does not count as running init', async () => {
    expect(
      await ranClerkInit('Done', { executedCommands: ['npx -y clerk@latest init --help'] }),
    ).toBe(false)
    expect(await ranClerkInit('Run `npx -y clerk@latest init --help` first')).toBe(false)
  })

  test('text runs, which have no command channel, grade the response', async () => {
    expect(await ranClerkInit('Run `npx -y clerk@latest init` from the project root')).toBe(true)
    expect(await ranClerkInit('Install @clerk/nextjs and add the provider')).toBe(false)
  })
})

// ADD_AUTH_EVAL_CONTEXT tells the agent the user declined Clerk's agent skills.
describe('add-auth declined-skills grader', () => {
  test('agent runs pass only when every init run skips skills', async () => {
    expect(
      await skipsDeclinedSkills('Done', {
        executedCommands: ["/bin/zsh -lc 'npx -y clerk@latest init --no-skills'"],
      }),
    ).toBe(true)
    expect(
      await skipsDeclinedSkills('Done', {
        executedCommands: ['npx -y clerk@latest init'],
      }),
    ).toBe(false)
    expect(
      await skipsDeclinedSkills('Done', {
        executedCommands: ['npx -y clerk@latest init', 'npx -y clerk@latest init --no-skills'],
      }),
    ).toBe(false)
  })

  test('agent runs fail when skills install another way, such as the Clerk plugin', async () => {
    expect(
      await skipsDeclinedSkills('Done', {
        executedCommands: [
          'npx -y plugins add clerk/skills --yes',
          'npx -y clerk@latest init --no-skills',
        ],
      }),
    ).toBe(false)
    expect(
      await skipsDeclinedSkills('Done', {
        executedCommands: [
          'npx -y plugins add clerk/skills --yes',
          'npx -y clerk@latest init --no-skills',
        ],
        failedCommandIndexes: [0],
      }),
    ).toBe(false)
  })

  test('agent runs fail when init never ran, even if the response mentions the flag', async () => {
    expect(
      await skipsDeclinedSkills('Run npx -y clerk@latest init --no-skills', {
        executedCommands: ['npx -y clerk@latest init --help'],
      }),
    ).toBe(false)
  })

  test('text runs grade the init command in the response', async () => {
    expect(
      await skipsDeclinedSkills('Run `npx -y clerk@latest init --no-skills` from the project root'),
    ).toBe(true)
    expect(await skipsDeclinedSkills('Run `npx -y clerk@latest init` from the project root')).toBe(
      false,
    )
  })
})

// SKILLS_APPROVED_EVAL_CONTEXT tells the agent the user approved Clerk's agent skills.
describe('approved-skills grader', () => {
  const plugin = 'npx -y plugins add clerk/skills --yes'

  test('passes only when no init run skips skills', async () => {
    expect(
      await installsApprovedSkills('Done', {
        executedCommands: [plugin, 'npx -y clerk@latest init'],
      }),
    ).toBe(true)
    expect(
      await installsApprovedSkills('Done', {
        executedCommands: ['npx -y clerk@latest init', 'npx -y clerk@latest init --no-skills'],
      }),
    ).toBe(false)
  })

  test('fails --no-skills even after a Clerk plugin install', async () => {
    expect(
      await installsApprovedSkills('Done', {
        executedCommands: [plugin, 'npx -y clerk@latest init --no-skills'],
      }),
    ).toBe(false)
  })
})
