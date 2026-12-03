import { createHash } from 'node:crypto'
import { lintPrompt, type LintFinding } from './lint/rules'
import {
  renderPrompt,
  SCENARIO_FILES,
  suitePromptPath,
  type PromptRepo,
  type ScenarioFile,
  type Suite,
} from './scenarios'

export type PromptText = {
  content: string
  sha256: string
  /**
   * The prompt without its suite's appended text, as the `plugin` start state installs the skill.
   * Each side renders it from its own scenario file, so a changed hint stays out of both copies.
   */
  skill?: string
}

function promptText(suite: Suite, raw: string): PromptText {
  const content = renderPrompt(suite, raw)
  return {
    content,
    sha256: sha256(content),
    skill: renderPrompt({ ...suite, append: undefined }, raw),
  }
}

/** A covered prompt whose text differs from the base branch. */
export type PromptVariant = {
  id: string
  /** Index into the scenario file's suites. */
  suite: number
  path: string
  label: string
  pr: PromptText
  main: PromptText
}

export type PromptPlan = {
  variants: PromptVariant[]
  /** Covered prompts that changed on disk but render to the same text as the base branch. */
  unchanged: string[]
  /** Docs' synced shared prompt matches clerk/skills `main`, which the clerk/skills gate covers. */
  upstream: string[]
  /** New prompt files: lint covers them, but there's nothing to compare against. */
  added: string[]
  lint: (LintFinding & { file: string })[]
}

export const DOCS_SHARED_PATH = 'clerk-docs/prompts/cli-setup.md'

export function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Which covered prompts a PR changes. A suite runs when its rendered prompt differs from the base
 * branch's, whether the prompt file or the scenario file (for example, its appended hint) changed.
 */
export function planPrompts(input: {
  repo: PromptRepo
  scenarios: ScenarioFile
  /** The base branch's scenario file, which renders the base side (for example, its old hint). */
  mainScenarios?: ScenarioFile
  readHead: (path: string) => string | undefined
  readMain: (path: string) => string | undefined
  /** The clerk-setup skill body on clerk/skills `main`, for Docs' synced shared prompt. */
  skillsMainPrompt?: string
}): PromptPlan {
  const plan: PromptPlan = { variants: [], unchanged: [], upstream: [], added: [], lint: [] }
  input.scenarios.suites.forEach((suite, index) => {
    const promptPath = suitePromptPath(SCENARIO_FILES[input.repo], suite)
    const head = input.readHead(promptPath)
    if (head === undefined)
      throw new Error(`The scenario file names a missing prompt: ${promptPath}`)
    const main = input.readMain(promptPath)
    plan.lint.push(...lintPrompt(head, main).map((finding) => ({ ...finding, file: promptPath })))
    if (main === undefined) {
      plan.added.push(promptPath)
      return
    }
    const baseSuite =
      input.mainScenarios?.suites.find((candidate) => candidate.prompt === suite.prompt) ?? suite
    const pr = promptText(suite, head)
    const base = promptText(baseSuite, main)
    if (pr.content === base.content) {
      if (head !== main) plan.unchanged.push(promptPath)
    } else if (
      promptPath === DOCS_SHARED_PATH &&
      input.skillsMainPrompt !== undefined &&
      head.trim() === input.skillsMainPrompt.trim()
    ) {
      plan.upstream.push(promptPath)
    } else {
      plan.variants.push({
        id: `v${plan.variants.length}`,
        suite: index,
        path: promptPath,
        label: suite.label,
        pr,
        main: base,
      })
    }
  })
  return plan
}

/** Nightly runs test the base branch's prompts as they are, against the previous night. */
export function nightlyVariants(input: {
  repo: PromptRepo
  scenarios: ScenarioFile
  read: (path: string) => string | undefined
}): PromptVariant[] {
  return input.scenarios.suites.flatMap((suite, index) => {
    const promptPath = suitePromptPath(SCENARIO_FILES[input.repo], suite)
    const raw = input.read(promptPath)
    if (raw === undefined)
      throw new Error(`The scenario file names a missing prompt: ${promptPath}`)
    const rendered = promptText(suite, raw)
    return [
      {
        id: `v${index}`,
        suite: index,
        path: promptPath,
        label: suite.label,
        pr: rendered,
        main: rendered,
      },
    ]
  })
}
