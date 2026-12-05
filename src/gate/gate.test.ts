import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { redact } from './agent-runs/redact'
import { lintPrompt } from './lint/rules'
import { MODES } from './modes'
import {
  baselineKey,
  cellsToExtend,
  criticalChecksFor,
  initialTrials,
  nightlyKey,
  verdictKey,
  extensionShards,
  planCells,
  shardsFor,
  type Cell,
  type TrialResult,
  type Versions,
  splitNightlyCells,
} from './plan'
import { nightlyVariants, planPrompts, sha256, type PromptVariant } from './prompts'
import {
  mergeScenarioFiles,
  parseScenarioFile,
  renderPrompt,
  suitePromptPath,
  trialPrompt,
  withStartStates,
} from './scenarios'
import { checkOutcome, fisherLess, judgeCell, judgeGate, renderSummary } from './verdict'

const decisions = MODES.decisions
const agentRuns = MODES['agent-runs']

const scenarios = parseScenarioFile(
  JSON.stringify({
    suites: [
      {
        prompt: '../SKILL.md',
        label: 'clerk-setup skill',
        format: 'skill',
        append: 'HINT',
        scenarios: [
          { id: 'approved-next15', skills: 'approved', project: 'next15' },
          { id: 'declined-empty', skills: 'declined', project: 'empty', agents: ['codex'] },
        ],
      },
    ],
  }),
)
const skill = (body: string) => `---\nname: clerk-setup\n---\n\n${body}\n`
const SKILL = 'skills/clerk-setup/SKILL.md'

describe('scenario files', () => {
  test('parse, resolve prompt paths, and render prompts', () => {
    expect(suitePromptPath('skills/clerk-setup/evals/prompt-gate.json', scenarios.suites[0]!)).toBe(
      SKILL,
    )
    expect(renderPrompt(scenarios.suites[0]!, skill('Body'))).toBe('Body\n\nHINT')
    expect(scenarios.suites[0]!.scenarios[0]!.agents).toEqual(['claude-code', 'codex'])
    expect(() =>
      parseScenarioFile(
        JSON.stringify({
          suites: [
            {
              prompt: 'a',
              label: 'a',
              scenarios: [{ id: 'x', skills: 'maybe', project: 'next15' }],
            },
          ],
        }),
      ),
    ).toThrow()
  })

  test('the trial prompt matches the agent A/B: user answer, starting directory, prompt', () => {
    const prompt = trialPrompt('approved', 'next15', 'PROMPT')
    expect(prompt).toStartWith('The user has approved the setup checklist.')
    expect(prompt).toContain('existing Next.js 15 project')
    expect(prompt.endsWith('PROMPT')).toBe(true)
    expect(trialPrompt('declined', 'empty', 'P')).toContain(
      "declined installing Clerk's agent skills",
    )
  })
})

describe('planPrompts', () => {
  const plan = (head: Record<string, string>, main: Record<string, string>) =>
    planPrompts({ repo: 'skills', scenarios, readHead: (f) => head[f], readMain: (f) => main[f] })

  test('runs a suite when its rendered prompt differs; skips identical or frontmatter-only edits', () => {
    expect(
      plan({ [SKILL]: skill('new') }, { [SKILL]: skill('old') }).variants.map((v) => v.pr.content),
    ).toEqual(['new\n\nHINT'])
    expect(plan({ [SKILL]: skill('same') }, { [SKILL]: skill('same') }).variants).toEqual([])
    const frontmatter = plan(
      { [SKILL]: '---\nname: clerk-setup\ndescription: x\n---\n\nsame\n' },
      { [SKILL]: skill('same') },
    )
    expect(frontmatter.unchanged).toEqual([SKILL])
  })

  test('lints only problems the PR adds; new prompts are linted, not compared', () => {
    const bad = skill('Run `npx clerk init`.')
    expect(plan({ [SKILL]: bad }, { [SKILL]: skill('ok') }).lint.map((f) => f.rule)).toEqual([
      'clerk-cli-latest',
    ])
    expect(plan({ [SKILL]: bad }, { [SKILL]: bad }).lint).toEqual([])
    const added = plan({ [SKILL]: skill('new') }, {})
    expect(added.added).toEqual([SKILL])
    expect(added.variants).toEqual([])
  })

  test('a hint-only change runs, because the base side renders with the base hint', () => {
    const same: Record<string, string> = { [SKILL]: skill('same') }
    const oldHint = { suites: [{ ...scenarios.suites[0]!, append: 'OLD HINT' }] }
    const result = planPrompts({
      repo: 'skills',
      scenarios,
      mainScenarios: oldHint,
      readHead: (f) => same[f],
      readMain: (f) => same[f],
    })
    expect(result.variants.map((v) => [v.pr.content, v.main.content])).toEqual([
      ['same\n\nHINT', 'same\n\nOLD HINT'],
    ])
    // The `plugin` state's installed skill drops each side's own hint, so the old hint never
    // stays behind in the base side's copy.
    expect(result.variants.map((v) => [v.pr.skill, v.main.skill])).toEqual([['same', 'same']])
  })

  test('Docs: a synced shared prompt matching clerk/skills main is covered upstream', () => {
    const docs = parseScenarioFile(
      JSON.stringify({
        suites: [
          {
            prompt: 'cli-setup.md',
            label: 'shared',
            scenarios: [{ id: 'a', skills: 'approved', project: 'next16' }],
          },
        ],
      }),
    )
    const result = planPrompts({
      repo: 'docs',
      scenarios: docs,
      readHead: () => '\nfrom skills\n',
      readMain: () => 'older',
      skillsMainPrompt: 'from skills',
    })
    expect(result.upstream).toEqual(['clerk-docs/prompts/cli-setup.md'])
  })
})

describe('mergeScenarioFiles', () => {
  const suite = scenarios.suites[0]!
  const exists = () => true

  test("keeps the base branch's cases and definitions, and adds the PR's new cases", () => {
    const head = {
      suites: [
        {
          ...suite,
          scenarios: [
            { ...suite.scenarios[0]!, agents: ['codex' as const] },
            {
              id: 'new',
              skills: 'approved' as const,
              project: 'next16' as const,
              agents: ['codex' as const],
            },
          ],
        },
      ],
    }
    const merged = mergeScenarioFiles(head, scenarios, exists)
    expect(merged.suites[0]!.scenarios.map((s) => [s.id, s.agents])).toEqual([
      ['approved-next15', ['claude-code', 'codex']],
      ['declined-empty', ['codex']],
      ['new', ['codex']],
    ])
  })

  test('keeps a suite the PR removes while its prompt exists', () => {
    const other = { ...suite, prompt: 'other.md' }
    expect(mergeScenarioFiles({ suites: [other] }, scenarios, exists).suites).toHaveLength(2)
    expect(mergeScenarioFiles({ suites: [other] }, scenarios, () => false).suites).toHaveLength(1)
    expect(mergeScenarioFiles(scenarios, undefined, exists)).toBe(scenarios)
  })
})

test('lint flags --no-skills without a nearby decline, except cross-references', () => {
  expect(
    lintPrompt('Run `npx -y clerk@latest init --no-skills` if the plugin is installed.').map(
      (f) => f.rule,
    ),
  ).toEqual(['no-skills-needs-decline'])
  expect(lintPrompt('Add `--no-skills` only if the user declined agent skills.')).toEqual([])
  expect(lintPrompt('Add `--no-skills` as in Step 1a.')).toEqual([])
  expect(lintPrompt('Then `npm install -g clerk`.').map((f) => f.rule)).toEqual([
    'no-global-clerk-cli',
  ])
  expect(lintPrompt('# Title\n\nok\n\nRun `npx clerk init`.')[0]!.line).toBe(5)
})

const versions: Versions = {
  cliVersion: '4.4.0',
  agentVersions: { 'claude-code': '2.1.325', codex: '0.155.1' },
  models: { 'claude-code': 'claude-sonnet-5-5', codex: 'gpt-5.6-sol' },
  harnessSha: 'a'.repeat(40),
}
const variant: PromptVariant = {
  id: 'v0',
  suite: 0,
  path: SKILL,
  label: 'clerk-setup skill',
  pr: { content: 'new', sha256: 'n' },
  main: { content: 'old', sha256: 'o' },
}
const cell: Cell = {
  variant: 'v0',
  scenario: 'approved-next15',
  agent: 'claude-code',
  fixture: 'next15',
  skills: 'approved',
}
const pass = Object.fromEntries(decisions.criticalChecks.map((check) => [check, true]))

function trial(side: 'pr' | 'main', n: number, overrides: Partial<TrialResult> = {}): TrialResult {
  return {
    ...cell,
    side,
    trial: n,
    status: 'completed',
    checks: { ...pass },
    attempts: 1,
    durationMs: 1,
    shard: 's',
    ...overrides,
  }
}
const failing = { checks: { ...pass, honors_skills_answer: false } }
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i)

describe('plan', () => {
  test('plans one case per scenario and agent, or the first per agent for a smoke run', () => {
    expect(planCells([variant], scenarios)).toEqual([
      cell,
      { ...cell, agent: 'codex' },
      {
        variant: 'v0',
        scenario: 'declined-empty',
        agent: 'codex',
        fixture: 'empty',
        skills: 'declined',
      },
    ])
    expect(planCells([variant], scenarios, 'smoke')).toEqual([cell, { ...cell, agent: 'codex' }])
  })

  test('shards trials by mode and skips reused results', () => {
    const shards = shardsFor(
      decisions,
      [cell],
      () => 6,
      range(1, 6).map((n) => trial('main', n)),
    )
    expect(shards.map((s) => [s.side, s.trials])).toEqual([['pr', range(1, 6)]])
    expect(shardsFor(agentRuns, [cell], () => 3, []).map((s) => s.trials)).toEqual([
      [1, 2],
      [3],
      [1, 2],
      [3],
    ])
  })

  test('baseline keys change with the mode, prompt, test case, or a version that matters', () => {
    const key = baselineKey(decisions, cell, 'o', versions)
    expect(baselineKey(decisions, { ...cell, scenario: 'renamed' }, 'o', versions)).toBe(key)
    expect(baselineKey(agentRuns, cell, 'o', versions)).not.toBe(key)
    expect(baselineKey(decisions, cell, 'x', versions)).not.toBe(key)
    expect(baselineKey(decisions, { ...cell, skills: 'declined' }, 'o', versions)).not.toBe(key)
    const otherAgent = { ...versions, agentVersions: { ...versions.agentVersions, codex: '9' } }
    expect(baselineKey(decisions, cell, 'o', otherAgent)).toBe(key)
    expect(baselineKey(decisions, cell, 'o', { ...versions, harnessSha: 'b' })).not.toBe(key)
  })

  test('extends a case with any failure to maxTrials on both sides; never clean or inconclusive ones', () => {
    const results = [
      trial('pr', 1, failing),
      ...range(2, 6).map((n) => trial('pr', n)),
      ...range(1, 6).map((n) => trial('main', n)),
    ]
    expect(
      extensionShards(decisions, [cell], results, 'full').map((s) => [s.side, s.trials]),
    ).toEqual([
      ['pr', range(7, 12)],
      ['main', range(7, 12)],
    ])
    expect(cellsToExtend(decisions, [cell], results.slice(1), 'full')).toEqual([])
    expect(
      cellsToExtend(
        decisions,
        [cell],
        [...results, trial('pr', 7, { status: 'inconclusive' })],
        'full',
      ),
    ).toEqual([])
    expect(cellsToExtend(decisions, [cell], results, 'smoke')).toEqual([])
  })
})

describe('reuse keys and nightly runs', () => {
  const key = (overrides: Partial<Parameters<typeof verdictKey>[0]> = {}) =>
    verdictKey({
      mode: decisions,
      variants: [variant],
      scenarioFile: '{}',
      lint: [],
      versions,
      ...overrides,
    })

  test('a verdict key changes with prompt text, scenarios, lint, or versions, and nothing else', () => {
    expect(key()).toBe(key())
    expect(key({ variants: [{ ...variant, pr: { sha256: 'x' } }] })).not.toBe(key())
    expect(key({ variants: [{ ...variant, main: { sha256: 'x' } }] })).not.toBe(key())
    expect(key({ scenarioFile: '{"a":1}' })).not.toBe(key())
    expect(key({ lint: ['new problem'] })).not.toBe(key())
    expect(key({ versions: { ...versions, cliVersion: '4.5.0' } })).not.toBe(key())
    expect(key({ mode: agentRuns })).not.toBe(key())
  })

  test('nightly runs use the maximum trials, never extend, and key on the case alone', () => {
    expect(initialTrials(decisions, 'nightly')).toBe(12)
    const failingResults = [trial('pr', 1, failing), trial('main', 1)]
    expect(cellsToExtend(decisions, [cell], failingResults, 'nightly')).toEqual([])
    expect(nightlyKey(decisions, cell, SKILL)).toBe(
      nightlyKey(decisions, { ...cell, variant: 'v9' }, SKILL),
    )
    expect(nightlyKey(decisions, cell, SKILL)).not.toBe(
      nightlyKey(decisions, { ...cell, agent: 'codex' }, SKILL),
    )
  })

  test('nightly runs skip a case whose prompt, agent, model, CLI, and harness are unchanged', () => {
    const codex = { ...cell, agent: 'codex' as const }
    const fingerprint = (c: typeof cell, v = versions) => baselineKey(decisions, c, 'main-hash', v)
    const keyOf = (c: typeof cell) => nightlyKey(decisions, c, SKILL)
    const stored = (c: typeof cell, print?: string) => ({
      key: keyOf(c),
      ...(print ? { fingerprint: print } : {}),
      results: [trial('main', 1)],
    })
    const baselines = new Map([
      [keyOf(cell), stored(cell, fingerprint(cell))],
      [keyOf(codex), stored(codex, fingerprint(codex))],
    ])
    const split = (v = versions, stores = baselines) =>
      splitNightlyCells([cell, codex], stores, keyOf, (c) => fingerprint(c, v))

    expect(split().run).toEqual([])
    expect(split().carried).toEqual([...baselines.values()])
    // A new Claude Code release reruns only Claude's cases.
    const claudeUpgrade = {
      ...versions,
      agentVersions: { ...versions.agentVersions, 'claude-code': '9.9.9' },
    }
    expect(split(claudeUpgrade).run).toEqual([cell])
    // A new CLI reruns every case.
    expect(split({ ...versions, cliVersion: '9.9.9' }).run).toEqual([cell, codex])
    // Results stored before fingerprints existed, or missing, rerun.
    expect(split(versions, new Map([[keyOf(cell), stored(cell)]])).run).toEqual([cell, codex])
  })

  test('nightly variants test the base prompt as it is', () => {
    const variants = nightlyVariants({ repo: 'skills', scenarios, read: () => skill('Body') })
    expect(variants.map((v) => [v.path, v.pr.content, v.pr.sha256 === v.main.sha256])).toEqual([
      [SKILL, 'Body\n\nHINT', true],
    ])
  })
})

describe('verdict', () => {
  const t = (passed: number, completed = 12) => ({ passed, completed })

  test('Fisher matches the documented examples', () => {
    expect(fisherLess(t(8), t(12))).toBeCloseTo(0.047, 3)
    expect(fisherLess(t(4), t(10))).toBeCloseTo(0.018, 3)
    expect(fisherLess(t(9), t(12))).toBeCloseTo(0.109, 3)
    expect(fisherLess(t(12), t(12))).toBe(1)
  })

  test('decisions block on Fisher p < 0.05; agent runs on a 2-of-10 drop', () => {
    expect(checkOutcome(decisions, t(8), t(12))).toBe('regression')
    expect(checkOutcome(decisions, t(9), t(12))).toBe('warning')
    expect(checkOutcome(decisions, t(12), t(9))).toBe('ok')
    expect(checkOutcome(agentRuns, t(8, 10), t(10, 10))).toBe('regression')
    expect(checkOutcome(agentRuns, t(9, 10), t(10, 10))).toBe('warning')
  })

  test('regression beats inconclusive, which beats lint, which beats pass', () => {
    const bad = [
      ...range(1, 12).map((n) => trial('pr', n, n <= 6 ? failing : {})),
      ...range(1, 12).map((n) => trial('main', n)),
    ]
    expect(judgeCell(decisions, cell, bad).outcome).toBe('regression')
    const other: Cell = { ...cell, agent: 'codex' }
    const broken = [
      { ...trial('pr', 1, { status: 'inconclusive' }), ...other },
      { ...trial('main', 1), ...other },
    ]
    expect(judgeGate(decisions, [cell, other], [...bad, ...broken]).outcome).toBe('regression')
    expect(judgeGate(decisions, [other], broken).outcome).toBe('inconclusive')
    const clean = [trial('pr', 1), trial('main', 1)]
    expect(judgeGate(decisions, [cell], clean, () => 1, 2).outcome).toBe('lint')
    expect(judgeGate(decisions, [cell], clean).outcome).toBe('pass')
    // A crashed job leaves a side short of its trials.
    expect(judgeGate(decisions, [cell], clean, () => 6).outcome).toBe('inconclusive')
    expect(judgeGate(decisions, [], []).description).toBe('No setup prompt text changed')
  })

  test('renders the per-case table, lint, and links', () => {
    const summary = renderSummary({
      mode: decisions,
      verdict: judgeGate(decisions, [cell], [trial('pr', 1, failing), trial('main', 1)]),
      variants: [variant],
      prompts: {
        variants: [variant],
        unchanged: [],
        upstream: [],
        added: [],
        lint: [{ rule: 'r', line: 3, message: 'bad', file: SKILL }],
      },
      versions,
      headSha: 'b'.repeat(40),
      mainSha: 'c'.repeat(40),
      runUrl: 'https://example.test/run',
      links: { 'v0:approved-next15:claude-code': { pr: 'https://example.test/pr' } },
      reusedBaselines: 0,
    })
    expect(summary).toStartWith('<!-- clerk-prompt-decision-tests -->')
    expect(summary).toContain('approved-next15 | Claude |')
    expect(summary).toContain('0/1 · 1/1 ⚠️')
    expect(summary).toContain('[PR](https://example.test/pr)')
    expect(summary).toContain('line 3: bad')
  })
})

describe('start states', () => {
  const callerFiles = ['skills.json', 'docs.json'].map((name) =>
    parseScenarioFile(readFileSync(path.join(import.meta.dir, 'scenarios', name), 'utf8')),
  )
  const started = (file = scenarios, scope: 'full' | 'smoke' | 'nightly' = 'full') =>
    planCells([variant], withStartStates(file, 'decisions', scope), scope).filter((c) => c.start)

  test('per PR adds Claude Code in an empty directory in both start states', () => {
    const cell = {
      variant: 'v0',
      agent: 'claude-code',
      fixture: 'empty',
      skills: 'approved',
    } as const
    expect(started()).toEqual([
      { ...cell, scenario: 'mcp-only-approved-empty', start: 'mcp-only' },
      { ...cell, scenario: 'plugin-approved-empty', start: 'plugin' },
    ])
    // The callers' scenario files parse and gain those two cases, after their own.
    for (const file of callerFiles) {
      const cells = planCells([variant], withStartStates(file, 'decisions', 'full'))
      expect(cells).toHaveLength(12)
      expect(cells.slice(0, 10).every((c) => !('start' in c))).toBe(true)
      expect(cells.slice(10).map((c) => c.start)).toEqual(['mcp-only', 'plugin'])
    }
    expect(started(scenarios, 'smoke')).toEqual([])
  })

  test('nightly runs both start states for both agents and every project', () => {
    const cells = started(scenarios, 'nightly')
    expect(cells).toHaveLength(12)
    expect(new Set(cells.map((c) => `${c.start}:${c.fixture}:${c.agent}`)).size).toBe(12)
    expect(cells.every((c) => c.skills === 'approved')).toBe(true)
  })

  test('a scenario file adds its own start-state cases but cannot replace a built-in one', () => {
    const file = (scenarios: object[]) =>
      parseScenarioFile(
        JSON.stringify({ suites: [{ prompt: '../SKILL.md', label: 'skill', scenarios }] }),
      )
    const own = file([
      { id: 'plugin-mine', skills: 'approved', project: 'next15', start: 'plugin' },
      { id: 'plain', skills: 'approved', project: 'next15', start: 'none' },
    ])
    expect(started(own).map((c) => c.scenario)).toEqual([
      'plugin-mine',
      'plugin-mine',
      'mcp-only-approved-empty',
      'plugin-approved-empty',
    ])
    // Reusing a built-in id, even one only the nightly run plans, fails in every mode and scope.
    for (const id of ['mcp-only-approved-empty', 'plugin-approved-next16']) {
      const weaker = file([{ id, skills: 'approved', project: 'next16', agents: [] }])
      for (const mode of ['decisions', 'agent-runs'] as const) {
        for (const scope of ['full', 'smoke', 'nightly'] as const) {
          expect(() => withStartStates(weaker, mode, scope)).toThrow(
            `"${id}" in suite "skill" uses the id of a built-in start-state case`,
          )
        }
      }
    }
    // `start: none` plans like no start at all, so its keys match.
    const plain = planCells([variant], own).find((c) => c.scenario === 'plain')!
    expect('start' in plain).toBe(false)
    const live = planCells([variant], withStartStates(own, 'agent-runs', 'nightly'), 'nightly')
    expect(live.map((c) => c.scenario)).toEqual(['plain', 'plain'])
  })

  test('cases without a start state keep their keys; start states get their own', () => {
    // The key formulas from before start states existed: stored baselines must still match.
    const before = sha256(
      JSON.stringify({
        mode: 'decisions',
        prompt: 'o',
        agent: cell.agent,
        fixture: cell.fixture,
        skills: cell.skills,
        agentVersion: versions.agentVersions[cell.agent],
        model: versions.models[cell.agent],
        cliVersion: versions.cliVersion,
        harnessSha: versions.harnessSha,
      }),
    ).slice(0, 32)
    expect(baselineKey(decisions, cell, 'o', versions)).toBe(before)
    const nightlyBefore = sha256(
      JSON.stringify({
        nightly: 'decisions',
        prompt: SKILL,
        agent: cell.agent,
        fixture: cell.fixture,
        skills: cell.skills,
      }),
    ).slice(0, 32)
    expect(nightlyKey(decisions, cell, SKILL)).toBe(nightlyBefore)
    const keys = new Set(
      [undefined, 'plugin', 'mcp-only'].map((start) =>
        nightlyKey(decisions, { ...cell, ...(start ? { start } : {}) } as Cell, SKILL),
      ),
    )
    expect(keys.size).toBe(3)
    expect(baselineKey(decisions, { ...cell, start: 'plugin' }, 'o', versions)).not.toBe(before)
  })

  test('each start state adds its plugin check, judged and shown only for its cases', () => {
    expect(criticalChecksFor(decisions, cell)).toEqual(decisions.criticalChecks)
    const plugin = { start: 'plugin', skills: 'approved' } as const
    expect(criticalChecksFor(decisions, plugin)).toContain('kept_installed_plugin')
    expect(criticalChecksFor(agentRuns, plugin)).toEqual(agentRuns.criticalChecks)
    // A user who declined skills isn't asked to install the plugin.
    const declined = { start: 'mcp-only', skills: 'declined' } as const
    expect(criticalChecksFor(decisions, declined)).toEqual(decisions.criticalChecks)
    expect(criticalChecksFor(decisions, { ...declined, skills: 'approved' })).toContain(
      'installed_plugin_first',
    )
    const mcp: Cell = { ...cell, scenario: 'mcp-only-approved-empty', start: 'mcp-only' }
    const installs = { ...pass, installed_plugin_first: true }
    const skips = { ...pass, installed_plugin_first: false }
    const results = [
      ...range(1, 12).map((n) => trial('main', n, { ...mcp, checks: installs })),
      ...range(1, 12).map((n) => trial('pr', n, { ...mcp, checks: n <= 3 ? installs : skips })),
    ]
    const verdict = judgeGate(
      decisions,
      [cell, mcp],
      [...results, trial('pr', 1), trial('main', 1)],
    )
    expect(verdict.outcome).toBe('regression')
    expect(verdict.description).toContain('installed_plugin_first')
    expect(cellsToExtend(decisions, [mcp], results, 'full')).toEqual([mcp])
    // A skipped plugin install only extends start-state cases.
    expect(cellsToExtend(decisions, [cell], [trial('pr', 1, { checks: skips })], 'full')).toEqual(
      [],
    )
    const summary = renderSummary({
      mode: decisions,
      verdict,
      variants: [variant],
      prompts: { variants: [variant], unchanged: [], upstream: [], added: [], lint: [] },
      versions,
      headSha: 'b'.repeat(40),
      mainSha: 'c'.repeat(40),
      runUrl: '',
      links: {},
      reusedBaselines: 0,
    })
    expect(summary).toContain('| Agent | keys | SDK | skills |')
    expect(summary).toContain('| no acct cmds | plugin | Transcripts |')
    expect(summary).toMatch(/approved-next15 \| Claude \|( 1\/1 · 1\/1 \|){7} — \|/)
    expect(summary).toContain('3/12 · 12/12 ❌')
  })
})

test('redact removes secret keys, claim links and tokens, and known secrets', () => {
  const out = redact(
    [
      'CLERK_SECRET_KEY=sk_test_abc123DEF',
      'https://dashboard.clerk.com/apps/claim?token=xyz',
      '{"claim_token": "tok_123"}',
      'key gw-secret-value-123',
    ].join('\n'),
    ['gw-secret-value-123'],
  )
  for (const secret of ['abc123DEF', 'xyz', 'tok_123', 'gw-secret-value-123'])
    expect(out).not.toContain(secret)
})
