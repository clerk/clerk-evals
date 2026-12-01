import { describe, expect, test } from 'bun:test'
import { GATE_CRITICAL_CHECKS, MAX_TRIALS } from './config'
import {
  baselineKey,
  cellsToExtend,
  extensionShards,
  planCells,
  shardsFor,
  type Cell,
  type TrialResult,
  type Versions,
} from './plan'
import { gatePrompt, planPrompts } from '../prompts'
import { redact } from './redact'
import { checkOutcome, judgeCell, judgeGate, renderSummary } from './verdict'

const skill = (body: string) => `---\nname: clerk-setup\n---\n\n${body}\n`

describe('planPrompts', () => {
  test('skips PRs that touch no covered file', () => {
    const plan = planPrompts({
      repo: 'skills',
      changedFiles: ['README.md'],
      readHead: () => skill('a'),
      readMain: () => skill('a'),
    })
    expect(plan).toEqual({ variants: [], unchanged: [], untested: [], upstream: [] })
  })

  test('tests SKILL.md text for any clerk-setup change and passes identical text', () => {
    const unchanged = planPrompts({
      repo: 'skills',
      changedFiles: ['skills/clerk-setup/evals/x.json'],
      readHead: () => skill('same'),
      readMain: () => skill('same'),
    })
    expect(unchanged.unchanged).toEqual(['skills/clerk-setup/SKILL.md'])
    expect(unchanged.variants).toHaveLength(0)

    const changed = planPrompts({
      repo: 'skills',
      changedFiles: ['skills/clerk-setup/SKILL.md'],
      readHead: () => skill('new'),
      readMain: () => skill('old'),
    })
    expect(changed.variants).toHaveLength(1)
    expect(changed.variants[0]!.pr.content).toBe('new')
    expect(changed.variants[0]!.main.content).toBe('old')
  })

  test('frontmatter-only changes do not change the prompt', () => {
    const plan = planPrompts({
      repo: 'skills',
      changedFiles: ['skills/clerk-setup/SKILL.md'],
      readHead: () => `---\nname: clerk-setup\ndescription: new\n---\n\nbody\n`,
      readMain: () => skill('body'),
    })
    expect(plan.unchanged).toHaveLength(1)
  })

  test('Docs: appends the Next.js hint to the shared prompt and reports untested prompts', () => {
    const files: Record<string, [string, string]> = {
      'clerk-docs/prompts/cli-setup.md': ['shared new', 'shared old'],
      'clerk-docs/prompts/nextjs-quickstart.md': ['next new', 'next old'],
      'clerk-docs/prompts/ios-quickstart.md': ['ios new', 'ios old'],
    }
    const plan = planPrompts({
      repo: 'docs',
      changedFiles: Object.keys(files),
      readHead: (file) => files[file]?.[0],
      readMain: (file) => files[file]?.[1],
    })
    expect(plan.variants.map((variant) => variant.path)).toEqual([
      'clerk-docs/prompts/cli-setup.md',
      'clerk-docs/prompts/nextjs-quickstart.md',
    ])
    expect(plan.variants[0]!.pr.content).toStartWith(
      'shared new\n\nThis prompt was copied from the Next.js quickstart.',
    )
    expect(plan.untested).toEqual(['clerk-docs/prompts/ios-quickstart.md'])
  })

  test('Docs: a synced shared prompt that matches clerk/skills main is covered upstream', () => {
    const plan = planPrompts({
      repo: 'docs',
      changedFiles: ['clerk-docs/prompts/cli-setup.md'],
      readHead: () => '\nfrom skills\n',
      readMain: () => 'older',
      skillsMainPrompt: 'from skills',
    })
    expect(plan.upstream).toEqual(['clerk-docs/prompts/cli-setup.md'])
    expect(plan.variants).toHaveLength(0)
  })
})

test('gatePrompt states the skills answer, the starting directory, then the prompt', () => {
  const prompt = gatePrompt('skills-declined', 'empty', 'PROMPT')
  expect(prompt).toContain("declined installing Clerk's agent skills")
  expect(prompt).toContain('This directory is empty.')
  expect(prompt.endsWith('PROMPT')).toBe(true)
})

const versions: Versions = {
  cliVersion: '4.4.0',
  agentVersions: { 'claude-code': '2.1.325', codex: '0.155.1' },
  models: { 'claude-code': 'claude-sonnet-5-5', codex: 'gpt-5.6-sol' },
  harnessSha: 'a'.repeat(40),
}
const variant = {
  id: 'v0',
  path: 'skills/clerk-setup/SKILL.md',
  label: 'clerk-setup skill',
  pr: { content: 'new', sha256: 'n' },
  main: { content: 'old', sha256: 'o' },
}
const cell: Cell = {
  variant: 'v0',
  agent: 'claude-code',
  fixture: 'next16',
  context: 'skills-approved',
}
const allPass = Object.fromEntries(GATE_CRITICAL_CHECKS.map((check) => [check, true]))

function trial(side: 'pr' | 'main', n: number, overrides: Partial<TrialResult> = {}): TrialResult {
  return {
    ...cell,
    side,
    trial: n,
    status: 'completed',
    graders: { ...allPass },
    attempts: 1,
    durationMs: 1,
    shard: 's',
    ...overrides,
  }
}
const failing = (check: string) => ({ graders: { ...allPass, [check]: false } })

describe('plan', () => {
  test('plans 12 cells per changed prompt, or 1 for a smoke run', () => {
    expect(planCells([variant])).toHaveLength(12)
    expect(planCells([variant, { ...variant, id: 'v1' }])).toHaveLength(24)
    expect(planCells([variant], 'smoke')).toEqual([cell])
  })

  test('splits trials into shards of two and skips reused results', () => {
    const shards = shardsFor([cell], () => 3, [
      trial('main', 1),
      trial('main', 2),
      trial('main', 3),
    ])
    expect(shards.map((shard) => [shard.side, shard.trials])).toEqual([
      ['pr', [1, 2]],
      ['pr', [3]],
    ])
    expect(new Set(shards.map((shard) => shard.id)).size).toBe(2)
  })

  test('baseline keys change with any version or the main prompt', () => {
    const key = baselineKey(cell, 'o', versions)
    expect(baselineKey(cell, 'o', { ...versions })).toBe(key)
    expect(baselineKey(cell, 'x', versions)).not.toBe(key)
    expect(baselineKey(cell, 'o', { ...versions, cliVersion: '4.4.1' })).not.toBe(key)
    expect(
      baselineKey(cell, 'o', {
        ...versions,
        agentVersions: { ...versions.agentVersions, codex: '1' },
      }),
    ).toBe(key)
    expect(
      baselineKey(cell, 'o', {
        ...versions,
        agentVersions: { ...versions.agentVersions, 'claude-code': '9' },
      }),
    ).not.toBe(key)
    expect(baselineKey({ ...cell, context: 'skills-declined' }, 'o', versions)).not.toBe(key)
  })

  test('extends a cell to 10 per side on both sides when either side fails a critical check', () => {
    const results = [
      trial('pr', 1),
      trial('pr', 2, failing('appropriate_init_flags')),
      trial('pr', 3),
      trial('main', 1),
      trial('main', 2),
      trial('main', 3),
    ]
    expect(cellsToExtend([cell], results, 'full')).toEqual([cell])
    const shards = extensionShards([cell], results, 'full')
    expect(shards.filter((shard) => shard.side === 'pr').flatMap((shard) => shard.trials)).toEqual([
      4, 5, 6, 7, 8, 9, 10,
    ])
    expect(shards.filter((shard) => shard.side === 'main')).toHaveLength(4)
    expect(extensionShards([cell], results, 'smoke')).toEqual([])
  })

  test('does not extend clean or inconclusive cells', () => {
    const clean = [1, 2, 3].flatMap((n) => [trial('pr', n), trial('main', n)])
    expect(cellsToExtend([cell], clean, 'full')).toEqual([])
    const broken = [...clean, trial('pr', 4, { status: 'inconclusive', graders: undefined })]
    expect(
      cellsToExtend([cell], [...broken, trial('pr', 2, failing('ran_clerk_init'))], 'full'),
    ).toEqual([])
  })
})

describe('verdict', () => {
  test('blocks a drop of 2 in 10, warns on 1, ignores gains', () => {
    const at = (passed: number) => ({ passed, completed: MAX_TRIALS })
    expect(checkOutcome(at(8), at(10))).toBe('regression')
    expect(checkOutcome(at(9), at(10))).toBe('warning')
    expect(checkOutcome(at(10), at(8))).toBe('ok')
    expect(checkOutcome(at(5), at(5))).toBe('ok')
    // The drop that motivated the gate: 4 of 4 to 1 of 4.
    expect(checkOutcome({ passed: 1, completed: 4 }, { passed: 4, completed: 4 })).toBe(
      'regression',
    )
    // Uneven trial counts compare rates.
    expect(checkOutcome({ passed: 8, completed: 9 }, { passed: 10, completed: 10 })).toBe('warning')
  })

  test('a regression wins over inconclusive cells, which win over a pass', () => {
    const other: Cell = { ...cell, fixture: 'empty' }
    const regression = [
      ...Array.from({ length: 10 }, (_, i) =>
        trial('pr', i + 1, i < 3 ? failing('appropriate_init_flags') : {}),
      ),
      ...Array.from({ length: 10 }, (_, i) => trial('main', i + 1)),
    ]
    const inconclusive = [
      { ...trial('pr', 1, { status: 'inconclusive', graders: undefined }), ...other },
      { ...trial('main', 1), ...other },
    ]
    expect(judgeCell(cell, regression).outcome).toBe('regression')
    expect(judgeCell(other, inconclusive).outcome).toBe('inconclusive')
    const both = judgeGate([cell, other], [...regression, ...inconclusive])
    expect(both.outcome).toBe('regression')
    expect(both.description).toContain('appropriate_init_flags')
    expect(both.description.length).toBeLessThanOrEqual(140)
    expect(judgeGate([other], inconclusive).outcome).toBe('inconclusive')
    const clean = [trial('pr', 1), trial('main', 1)]
    expect(judgeGate([cell], clean).outcome).toBe('pass')
    expect(judgeGate([cell], [trial('pr', 1)]).outcome).toBe('inconclusive')
    // A crashed matrix job leaves a side short of its trials.
    expect(judgeGate([cell], clean, () => 3).outcome).toBe('inconclusive')
  })

  test('renders a per-cell, per-check table with transcript links', () => {
    const results = [trial('pr', 1, failing('hidden_functional_tests')), trial('main', 1)]
    const summary = renderSummary({
      verdict: judgeGate([cell], results),
      variants: [variant],
      prompts: {
        variants: [variant],
        unchanged: [],
        untested: ['clerk-docs/prompts/ios-quickstart.md'],
        upstream: [],
      },
      versions,
      headSha: 'b'.repeat(40),
      mainSha: 'c'.repeat(40),
      runUrl: 'https://example.test/run',
      links: { 'v0:claude-code:next16:skills-approved': { pr: 'https://example.test/pr' } },
      reusedBaselines: 0,
    })
    expect(summary).toContain('<!-- clerk-prompt-eval-gate -->')
    expect(summary).toContain('Claude / next16 / skills approved')
    expect(summary).toContain('0/1 · 1/1 ❌')
    expect(summary).toContain('[PR](https://example.test/pr)')
    expect(summary).toContain('ios-quickstart.md')
  })
})

test('redact removes secret keys, claim links and tokens, and known secrets', () => {
  const text = [
    'CLERK_SECRET_KEY=sk_test_abc123DEF',
    'Claim: https://dashboard.clerk.com/apps/claim?token=xyz',
    '{"claim_token": "tok_123"}',
    'https://example.com/x?token=abc&y=1',
    'key gw-secret-value-123',
  ].join('\n')
  const out = redact(text, ['gw-secret-value-123'])
  expect(out).not.toContain('abc123DEF')
  expect(out).not.toContain('xyz')
  expect(out).not.toContain('tok_123')
  expect(out).not.toContain('token=abc')
  expect(out).not.toContain('gw-secret-value-123')
  expect(out).toContain('sk_test_[redacted]')
})
