import { createHash } from 'node:crypto'
import {
  ADD_AUTH_EVAL_CONTEXT,
  SKILLS_APPROVED_EVAL_CONTEXT,
  stripSkillFrontmatter,
} from '@/src/eval-prompt'
import {
  fixtureContext,
  NEXTJS_QUICKSTART_HINT,
  type Fixture,
} from '@/src/experiments/nextjs-prompt-ab/experiment'

/** The user's answer to the setup checklist's agent-skills item, as eval context text. */
export type SkillsContext = 'skills-approved' | 'skills-declined'
export const CONTEXT_TEXT: Record<SkillsContext, string> = {
  'skills-approved': SKILLS_APPROVED_EVAL_CONTEXT,
  'skills-declined': ADD_AUTH_EVAL_CONTEXT,
}

/** Which repository's prompts a gate run covers. */
export type PromptRepo = 'skills' | 'docs'

export const COVERED_PREFIX: Record<PromptRepo, string> = {
  skills: 'skills/clerk-setup/',
  docs: 'clerk-docs/prompts/',
}

type PromptSource = {
  path: string
  label: string
  /** Turns the file as committed into the text an agent receives. */
  render: (raw: string) => string
}

export const SKILLS_SETUP_PATH = 'skills/clerk-setup/SKILL.md'
export const DOCS_SHARED_PATH = 'clerk-docs/prompts/cli-setup.md'

/** Prompts the gate has test cases for. Other covered files are reported as untested. */
export const TESTED_PROMPTS: Record<PromptRepo, readonly PromptSource[]> = {
  skills: [
    {
      path: SKILLS_SETUP_PATH,
      label: 'clerk-setup skill',
      render: (raw) => stripSkillFrontmatter(raw).trim(),
    },
  ],
  docs: [
    {
      path: DOCS_SHARED_PATH,
      label: 'shared setup prompt + Next.js hint',
      // The Docs Next.js quickstart card appends this hint to the shared prompt.
      render: (raw) => `${raw.trim()}\n\n${NEXTJS_QUICKSTART_HINT}`,
    },
    {
      path: 'clerk-docs/prompts/nextjs-quickstart.md',
      label: 'Next.js quickstart prompt',
      render: (raw) => raw.trim(),
    },
  ],
}

export type PromptText = { content: string; sha256: string }
export type PromptVariant = {
  id: string
  path: string
  label: string
  pr: PromptText
  main: PromptText
}

export type PromptPlan = {
  /** Tested prompts whose text differs from `main`. */
  variants: PromptVariant[]
  /** Tested prompts that changed on disk but render to the same text as `main`. */
  unchanged: string[]
  /** Covered files that changed but have no test cases, or were added or deleted. */
  untested: string[]
  /** Docs' shared prompt matches clerk/skills `main`, which the clerk/skills gate covers. */
  upstream: string[]
}

export function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function text(content: string): PromptText {
  return { content, sha256: sha256(content) }
}

export function planPrompts(input: {
  repo: PromptRepo
  changedFiles: readonly string[]
  readHead: (path: string) => string | undefined
  readMain: (path: string) => string | undefined
  /** The clerk-setup skill body on clerk/skills `main`, for Docs' synced shared prompt. */
  skillsMainPrompt?: string
}): PromptPlan {
  const covered = input.changedFiles.filter((file) => file.startsWith(COVERED_PREFIX[input.repo]))
  const plan: PromptPlan = { variants: [], unchanged: [], untested: [], upstream: [] }
  if (!covered.length) return plan

  const sources = TESTED_PROMPTS[input.repo]
  // In clerk/skills, a change to any clerk-setup file can only matter through SKILL.md's text.
  const candidates =
    input.repo === 'skills' ? sources : sources.filter((source) => covered.includes(source.path))
  for (const source of candidates) {
    const head = input.readHead(source.path)
    const main = input.readMain(source.path)
    if (head === undefined || main === undefined) {
      if (covered.includes(source.path)) plan.untested.push(source.path)
      continue
    }
    const pr = text(source.render(head))
    const base = text(source.render(main))
    if (pr.sha256 === base.sha256) {
      plan.unchanged.push(source.path)
    } else if (
      source.path === DOCS_SHARED_PATH &&
      input.skillsMainPrompt !== undefined &&
      head.trim() === input.skillsMainPrompt.trim()
    ) {
      plan.upstream.push(source.path)
    } else {
      plan.variants.push({
        id: `v${plan.variants.length}`,
        path: source.path,
        label: source.label,
        pr,
        main: base,
      })
    }
  }
  const tested = new Set(sources.map((source) => source.path))
  if (input.repo === 'docs') {
    plan.untested.push(...covered.filter((file) => !tested.has(file)))
  }
  return plan
}

/** The full task text for one trial, before the runner's own "don't ask questions" preamble. */
export function gatePrompt(context: SkillsContext, fixture: Fixture, prompt: string): string {
  return [
    CONTEXT_TEXT[context],
    fixtureContext(fixture),
    'The following is the Clerk setup prompt:',
    prompt,
  ].join('\n\n---\n\n')
}
