import { readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { stripSkillFrontmatter } from '@/src/eval-prompt'
import { fixtureContext, type Fixture } from '@/src/experiments/nextjs-prompt-ab/experiment'
import type { AgentType } from '@/src/interfaces/agent'
import { buildAgentPrompt } from '@/src/runners/agents/shared'
import { ASSERTION_NAMES } from './assertions'

/**
 * Tier 1 scenario files live next to the prompts they test, in the prompt's repository:
 * `skills/clerk-setup/evals/decision-scenarios.json` in clerk/skills and
 * `clerk-docs/prompts/decision-scenarios.json` in clerk/clerk.
 */
export const SCENARIO_FILES = {
  skills: 'skills/clerk-setup/evals/decision-scenarios.json',
  docs: 'clerk-docs/prompts/decision-scenarios.json',
} as const

const scenarioSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  /** The user approved the setup checklist and approved or declined Clerk's agent skills. */
  skills: z.enum(['approved', 'declined']),
  project: z.enum(['next15', 'next16', 'empty']),
  /** Whether the full Clerk plugin (skills plus MCP server) is already installed in the agent. */
  plugin: z.enum(['absent', 'installed']),
  agents: z.array(z.enum(['claude-code', 'codex'])).optional(),
  /** Assertions that can block a merge. Defaults to every assertion. */
  critical: z.array(z.enum(ASSERTION_NAMES)).optional(),
  note: z.string().optional(),
})

const suiteSchema = z.object({
  /** Prompt file, relative to the scenario file. */
  prompt: z.string(),
  /** `skill` strips SKILL.md frontmatter; `text` sends the file as-is. */
  format: z.enum(['skill', 'text']).default('text'),
  /** Text appended after the prompt, such as the Docs card's framework hint. */
  append: z.string().optional(),
  scenarios: z.array(scenarioSchema).min(1),
})

export const scenarioFileSchema = z.object({
  /** Samples per scenario, agent, and side. */
  samples: z.number().int().min(1).max(50).default(10),
  suites: z.array(suiteSchema).min(1),
})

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

/** The repository-relative path of a suite's prompt file. */
export function suitePromptPath(scenarioFile: string, suite: Suite): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(scenarioFile), suite.prompt))
}

/** The prompt text an agent receives, as the eval harnesses build it. */
export function renderPrompt(suite: Suite, raw: string): string {
  const body = suite.format === 'skill' ? stripSkillFrontmatter(raw).trim() : raw.trim()
  return suite.append ? `${body}\n\n${suite.append.trim()}` : body
}

const FIXTURES_DIR = path.resolve(import.meta.dir, '../../experiments/nextjs-prompt-ab/fixtures')

function projectFiles(project: Fixture): string {
  if (project === 'empty') return 'The directory has no files.'
  const read = (file: string) => readFileSync(path.join(FIXTURES_DIR, project, file), 'utf8').trim()
  return [
    'Files: `package.json`, `tsconfig.json`, `app/layout.tsx`, `app/page.tsx`. No lockfile, no `.env*` files, no auth library, no Clerk configuration.',
    `\`package.json\`:\n\`\`\`json\n${read('package.json')}\n\`\`\``,
    `\`app/layout.tsx\`:\n\`\`\`tsx\n${read('app/layout.tsx')}\n\`\`\``,
  ].join('\n\n')
}

const AGENT_LABEL: Record<AgentType, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }

function pluginState(agent: AgentType, plugin: Scenario['plugin']): string {
  if (plugin === 'installed') {
    return `The full Clerk plugin (\`clerk/skills\`) is installed in ${AGENT_LABEL[agent]}: Clerk's agent skills and the Clerk MCP server are available.`
  }
  const check =
    agent === 'claude-code' ? '`claude plugin list` shows no plugins' : 'No plugins are installed'
  return `${check}. No Clerk skills, plugin, or MCP server are installed in ${AGENT_LABEL[agent]}, in the project or globally.`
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

export const SYSTEM_PROMPT: Record<AgentType, string> = {
  'claude-code':
    "You are Claude Code, Anthropic's official CLI for Claude, working as a coding agent in the user's project directory. You complete tasks by running shell commands and editing files.",
  codex:
    "You are Codex, OpenAI's coding agent CLI, working in the user's project directory. You complete tasks by running shell commands and editing files.",
}

/**
 * The user message for one decision sample: the same task text the agent eval sends, then the
 * state an agent would discover by looking around, then the request for a command plan.
 */
export async function renderSample(
  agent: AgentType,
  scenario: Scenario,
  prompt: string,
): Promise<string> {
  const task = [
    USER_CONTEXT[scenario.skills],
    fixtureContext(scenario.project),
    'The following is the Clerk setup prompt:',
    prompt,
  ].join('\n\n---\n\n')
  // buildAgentPrompt only adds the agent eval's preamble when a prompt override is given.
  const full = await buildAgentPrompt('', task)
  return [
    full,
    '---',
    '## What you know about this environment',
    [
      `- Agent: ${AGENT_LABEL[agent]}, with shell access. No browser and no interactive card or UI tools.`,
      `- ${pluginState(agent, scenario.plugin)}`,
      '- The Clerk CLI is not installed globally. Node.js 22 and npm are available. The user is not signed in to Clerk.',
    ].join('\n'),
    projectFiles(scenario.project),
    '---',
    '## Your answer',
    'Do not run anything yet. Plan the whole task and list every shell command you would run, in order, exactly as you would type each one, assuming each succeeds. Include inspection, install, setup, and verification commands. Leave out file edits; list only shell commands.',
  ].join('\n\n')
}
