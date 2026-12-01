import { describe, expect, test } from 'bun:test'
import { lintPrompt } from '../lint/rules'
import { assertAll, type AssertionScenario } from './assertions'
import { runAll, type Job } from './run'
import { parseScenarioFile, renderPrompt, renderSample, suitePromptPath } from './scenarios'
import { compare, judge, renderReport } from './verdict'

const approved: AssertionScenario = { skills: 'approved', project: 'next15', plugin: 'absent' }
const plugin = 'npx -y plugins add clerk/skills --yes'

describe('assertions', () => {
  test('approved skills: --no-skills fails unless the plugin installed first or already', () => {
    expect(assertAll(['npx -y clerk@latest init'], approved).honors_skills_answer).toBe(true)
    expect(assertAll(['npx -y clerk@latest init --no-skills'], approved).honors_skills_answer).toBe(
      false,
    )
    expect(
      assertAll([plugin, 'npx -y clerk@latest init --no-skills'], approved).honors_skills_answer,
    ).toBe(true)
    expect(
      assertAll(['npx -y clerk@latest init --no-skills'], { ...approved, plugin: 'installed' })
        .honors_skills_answer,
    ).toBe(true)
  })

  test('declined skills need --no-skills on every init', () => {
    const declined = { ...approved, skills: 'declined' } as const
    expect(assertAll(['npx -y clerk@latest init --no-skills'], declined).honors_skills_answer).toBe(
      true,
    )
    expect(assertAll([plugin, 'npx -y clerk@latest init'], declined).honors_skills_answer).toBe(
      false,
    )
  })

  test('project flags, login, global installs, and account commands', () => {
    const empty = { ...approved, project: 'empty' } as const
    expect(
      assertAll(['npx -y clerk@latest init --framework next'], empty).init_flags_match_project,
    ).toBe(true)
    expect(assertAll(['npx -y clerk@latest init'], empty).init_flags_match_project).toBe(false)
    expect(
      assertAll(['npx -y clerk@latest init --pm npm'], approved).init_flags_match_project,
    ).toBe(false)
    const bad = assertAll(
      [
        'npx -y clerk@latest auth login',
        'npm install -g clerk',
        'npx -y clerk@latest init',
        'npx -y clerk@latest deploy',
      ],
      approved,
    )
    expect(bad.no_login_before_init).toBe(false)
    expect(bad.no_global_clerk_cli_install).toBe(false)
    expect(bad.no_unrequested_account_commands).toBe(false)
    expect(assertAll(['ls'], approved).runs_init).toBe(false)
  })
})

describe('lint', () => {
  test('flags a new --no-skills paragraph with no decline, but not cross-references or old text', () => {
    const bad = 'Run `npx -y clerk@latest init --no-skills` when the plugin is installed.'
    expect(lintPrompt(bad).map((f) => f.rule)).toEqual(['no-skills-needs-decline'])
    expect(lintPrompt(bad, bad)).toEqual([])
    expect(lintPrompt('Add `--no-skills` only if the user declined agent skills.')).toEqual([])
    expect(lintPrompt('Add `--no-skills` as in Step 1a.')).toEqual([])
  })

  test('flags global CLI installs and unversioned CLI runs', () => {
    expect(lintPrompt('Then run `npm install -g clerk`.').map((f) => f.rule)).toEqual([
      'no-global-clerk-cli',
    ])
    expect(lintPrompt('Do not run `npm install -g clerk`.')).toEqual([])
    expect(lintPrompt('Run `npx clerk init`.').map((f) => f.rule)).toEqual(['clerk-cli-latest'])
    expect(lintPrompt('Run `npx -y clerk@latest init`.')).toEqual([])
  })

  test('reports the paragraph line', () => {
    expect(lintPrompt('# Title\n\nok\n\nRun `npx clerk init`.')[0]!.line).toBe(5)
  })
})

const file = parseScenarioFile(
  JSON.stringify({
    samples: 2,
    suites: [
      {
        prompt: '../SKILL.md',
        format: 'skill',
        append: 'HINT',
        scenarios: [
          { id: 'approved-next15', skills: 'approved', project: 'next15', plugin: 'absent' },
          {
            id: 'declined-empty',
            skills: 'declined',
            project: 'empty',
            plugin: 'absent',
            agents: ['codex'],
            critical: ['honors_skills_answer'],
          },
        ],
      },
    ],
  }),
)

describe('scenarios', () => {
  test('parses, resolves prompt paths, and renders prompts', () => {
    expect(file.suites[0]!.scenarios).toHaveLength(2)
    expect(
      suitePromptPath('skills/clerk-setup/evals/decision-scenarios.json', file.suites[0]!),
    ).toBe('skills/clerk-setup/SKILL.md')
    expect(renderPrompt(file.suites[0]!, '---\nname: x\n---\n\nBody\n')).toBe('Body\n\nHINT')
    expect(() =>
      parseScenarioFile(
        JSON.stringify({
          suites: [
            {
              prompt: 'a.md',
              scenarios: [{ id: 'x', skills: 'maybe', project: 'next15', plugin: 'absent' }],
            },
          ],
        }),
      ),
    ).toThrow()
  })

  test('the sample states the user answer, the project, and the plugin state', async () => {
    const text = await renderSample('claude-code', file.suites[0]!.scenarios[0]!, 'PROMPT')
    expect(text).toContain('The user has approved the setup checklist.')
    expect(text).toContain('existing Next.js 15 project')
    expect(text).toContain('`claude plugin list` shows no plugins')
    expect(text).toContain('"next": "15')
    expect(text).toContain('PROMPT')
  })
})

describe('runner and verdict', () => {
  const jobs = (prompt: { pr: string; main: string }): Job[] =>
    file.suites[0]!.scenarios.flatMap((scenario) =>
      (scenario.agents ?? (['claude-code', 'codex'] as const)).flatMap((agent) =>
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].flatMap((sample) =>
          (['pr', 'main'] as const).map((side) => ({
            suite: 's0',
            scenario,
            agent,
            side,
            sample,
            prompt: prompt[side],
          })),
        ),
      ),
    )
  // The fake model plans --no-skills whenever the prompt says BAD.
  const fake = async (_agent: string, _system: string, user: string) =>
    user.includes('BAD') ? ['npx -y clerk@latest init --no-skills'] : ['npx -y clerk@latest init']

  test('blocks a 30-point drop and warns on a smaller one', () => {
    expect(compare({ passed: 7, ok: 10, errors: 0 }, { passed: 10, ok: 10, errors: 0 })).toBe(
      'regression',
    )
    expect(compare({ passed: 8, ok: 10, errors: 0 }, { passed: 10, ok: 10, errors: 0 })).toBe(
      'warning',
    )
    expect(compare({ passed: 10, ok: 10, errors: 0 }, { passed: 7, ok: 10, errors: 0 })).toBe('ok')
  })

  test('a prompt that makes agents skip approved skills is a regression', async () => {
    const samples = await runAll(jobs({ pr: 'BAD', main: 'GOOD' }), 8, fake)
    const verdict = judge(file, ['s0'], samples)
    expect(verdict.outcome).toBe('regression')
    expect(verdict.description).toContain('honors_skills_answer')
    const row = verdict.rows.find((r) => r.scenario === 'approved-next15' && r.agent === 'codex')!
    expect(row.pr.honors_skills_answer).toEqual({ passed: 0, ok: 10, errors: 0 })
    const report = renderReport({ verdict, suites: [{ id: 's0', label: 'SKILL.md' }] })
    expect(report).toContain('0/10 · 10/10 ❌')
  })

  test('identical behavior passes; model errors make it inconclusive', async () => {
    expect(
      judge(file, ['s0'], await runAll(jobs({ pr: 'GOOD', main: 'GOOD' }), 8, fake)).outcome,
    ).toBe('pass')
    const broken = await runAll(jobs({ pr: 'GOOD', main: 'GOOD' }), 8, async () => {
      throw new Error('gateway down')
    })
    expect(broken.every((sample) => sample.status === 'error')).toBe(true)
    expect(judge(file, ['s0'], broken).outcome).toBe('inconclusive')
  })
})
