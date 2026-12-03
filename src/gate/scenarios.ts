import path from 'node:path'
import { z } from 'zod'
import { stripSkillFrontmatter } from '@/src/eval-prompt'
import { fixtureContext, type Fixture } from '@/src/experiments/nextjs-prompt-ab/experiment'
import { START_STATES } from './fake-world/start-state'

/**
 * Scenario files live next to the prompts they test, in each prompt's repository. They say
 * which prompt files the gate covers, how to render each one, and which cases to run.
 */
export const SCENARIO_FILES = {
  skills: 'skills/clerk-setup/evals/prompt-gate.json',
  docs: 'clerk-docs/prompts/prompt-gate.json',
} as const
export type PromptRepo = keyof typeof SCENARIO_FILES

const scenarioSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  /** The user approved the setup checklist and approved or declined Clerk's agent skills. */
  skills: z.enum(['approved', 'declined']),
  project: z.enum(['next15', 'next16', 'empty']),
  agents: z.array(z.enum(['claude-code', 'codex'])).default(['claude-code', 'codex']),
  /**
   * What the agent has before the session (decision tests only): nothing, the Clerk plugin, or
   * only a Clerk MCP server. See `fake-world/start-state.ts`.
   */
  start: z.enum(START_STATES).optional(),
  note: z.string().optional(),
})

const suiteSchema = z.object({
  /** Prompt file, relative to the scenario file. */
  prompt: z.string(),
  /** Short name for reports. */
  label: z.string(),
  /** `skill` strips SKILL.md frontmatter; `text` sends the file as-is. */
  format: z.enum(['skill', 'text']).default('text'),
  /** Text appended after the prompt, such as the Docs card's framework hint. */
  append: z.string().optional(),
  scenarios: z.array(scenarioSchema).min(1),
})

export const scenarioFileSchema = z.object({ suites: z.array(suiteSchema).min(1) })

export type Scenario = z.infer<typeof scenarioSchema>
export type Suite = z.infer<typeof suiteSchema>
export type ScenarioFile = z.infer<typeof scenarioFileSchema>

export function parseScenarioFile(text: string): ScenarioFile {
  const parsed = scenarioFileSchema.parse(JSON.parse(text))
  for (const suite of parsed.suites) {
    const ids = suite.scenarios.map((scenario) => scenario.id)
    const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
    if (duplicate) throw new Error(`Duplicate scenario id in ${suite.prompt}: ${duplicate}`)
  }
  return parsed
}

/**
 * The cases a PR runs: the base branch's cases plus any the PR adds. A PR can't drop or weaken a
 * case on the base branch, because the base definition wins for every id both files share. A
 * suite the PR removes still runs while its prompt file exists.
 */
export function mergeScenarioFiles(
  head: ScenarioFile,
  main: ScenarioFile | undefined,
  promptExists: (suite: Suite) => boolean,
): ScenarioFile {
  if (!main) return head
  const suites = head.suites.map((suite) => {
    const base = main.suites.find((candidate) => candidate.prompt === suite.prompt)
    if (!base) return suite
    const ids = new Set(base.scenarios.map((scenario) => scenario.id))
    return {
      ...suite,
      scenarios: [
        ...base.scenarios,
        ...suite.scenarios.filter((scenario) => !ids.has(scenario.id)),
      ],
    }
  })
  const dropped = main.suites.filter(
    (base) => !head.suites.some((suite) => suite.prompt === base.prompt) && promptExists(base),
  )
  return { suites: [...suites, ...dropped] }
}

/**
 * Start-state cases the harness adds to every suite in the decision tests, so callers' scenario
 * files don't have to list them. Per PR, Claude Code in an empty directory in both start states:
 * `mcp-only` is the case where prompt wording moved the result (clerk/clerk-evals#84: 2/15 vs
 * 11/15 runs installed the plugin), and `plugin` catches a prompt that tells agents to install the
 * plugin again. Nightly runs the full matrix of both start states, both agents, and every project.
 */
const PER_PR_START_SCENARIOS: Scenario[] = (['mcp-only', 'plugin'] as const).map((start) => ({
  id: `${start}-approved-empty`,
  skills: 'approved' as const,
  project: 'empty' as const,
  start,
  agents: ['claude-code' as const],
}))

const NIGHTLY_START_SCENARIOS: Scenario[] = (['mcp-only', 'plugin'] as const).flatMap((start) =>
  (['next15', 'next16', 'empty'] as const).map((project) => ({
    id: `${start}-approved-${project}`,
    skills: 'approved' as const,
    project,
    start,
    agents: ['claude-code' as const, 'codex' as const],
  })),
)

const BUILT_IN_START_IDS = new Set(
  [...PER_PR_START_SCENARIOS, ...NIGHTLY_START_SCENARIOS].map((scenario) => scenario.id),
)

/**
 * The cases a run plans. Decision tests get the start-state cases for their scope (none for
 * smoke runs). They always run as written here: a scenario file can't use their ids, so a PR
 * can't replace one with a weaker case. Agent runs create real apps and can't set a start state,
 * so they drop any case that has one.
 */
export function withStartStates(
  file: ScenarioFile,
  mode: 'decisions' | 'agent-runs',
  scope: 'full' | 'smoke' | 'nightly',
): ScenarioFile {
  for (const suite of file.suites) {
    for (const scenario of suite.scenarios) {
      if (BUILT_IN_START_IDS.has(scenario.id)) {
        throw new Error(
          `Scenario "${scenario.id}" in suite "${suite.label}" uses the id of a built-in start-state case; rename it`,
        )
      }
    }
  }
  const extra =
    mode !== 'decisions'
      ? []
      : scope === 'nightly'
        ? NIGHTLY_START_SCENARIOS
        : scope === 'full'
          ? PER_PR_START_SCENARIOS
          : []
  return {
    suites: file.suites.map((suite) => {
      const own = suite.scenarios.filter(
        (scenario) => mode === 'decisions' || (scenario.start ?? 'none') === 'none',
      )
      return { ...suite, scenarios: [...own, ...extra] }
    }),
  }
}

/** The repository-relative path of a suite's prompt file. */
export function suitePromptPath(scenarioFile: string, suite: Suite): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(scenarioFile), suite.prompt))
}

/** The prompt text an agent receives, as the Docs card or skill loader delivers it. */
export function renderPrompt(suite: Pick<Suite, 'format' | 'append'>, raw: string): string {
  const body = suite.format === 'skill' ? stripSkillFrontmatter(raw).trim() : raw.trim()
  return suite.append ? `${body}\n\n${suite.append.trim()}` : body
}

/**
 * What the user said, in the agent A/B's words. A real user approves the checklist without
 * repeating each item, so "approved" doesn't spell out the skills item.
 */
export const USER_CONTEXT: Record<Scenario['skills'], string> = {
  approved:
    'The user has approved the setup checklist. This is a non-interactive evaluation: do not wait for another reply. Stop any dev server before finishing.',
  declined:
    "The user has approved the setup checklist but declined installing Clerk's agent skills. This is a non-interactive evaluation: do not wait for another reply. Stop any dev server before finishing.",
}

/** The task text for one trial, before the runner's "don't ask questions" preamble. */
export function trialPrompt(skills: Scenario['skills'], project: Fixture, prompt: string): string {
  return [
    USER_CONTEXT[skills],
    fixtureContext(project),
    'The following is the Clerk setup prompt:',
    prompt,
  ].join('\n\n---\n\n')
}
