/**
 * Tier 0 of the prompt gate: text rules on setup prompt files. Each rule names a decision an agent
 * got wrong before. Only problems a PR adds are reported, so an existing problem on `main` never
 * blocks an unrelated change.
 */
export type LintFinding = { rule: string; line: number; message: string }

type Paragraph = { text: string; line: number }

function paragraphs(text: string): Paragraph[] {
  const out: Paragraph[] = []
  let start = 0
  const lines = text.split('\n')
  lines.forEach((line, index) => {
    if (line.trim() === '') {
      if (index > start) out.push({ text: lines.slice(start, index).join('\n'), line: start + 1 })
      start = index + 1
    }
  })
  if (start < lines.length) out.push({ text: lines.slice(start).join('\n'), line: start + 1 })
  return out
}

type Rule = { id: string; check: (paragraph: string) => string | undefined }

export const RULES: readonly Rule[] = [
  {
    // An agent that sees `--no-skills` without a decline next to it skips skills the user approved.
    id: 'no-skills-needs-decline',
    check: (text) =>
      // A cross-reference ("as in Step 1a") points at the condition instead of repeating it.
      /--no-skills\b/.test(text) &&
      !/\bdeclin/i.test(text) &&
      !/\bas (?:in|described in) Step\b/i.test(text)
        ? '`--no-skills` must sit next to the condition that the user declined agent skills.'
        : undefined,
  },
  {
    id: 'no-global-clerk-cli',
    check: (text) =>
      /\b(?:npm\s+(?:install|i|add)|pnpm\s+add|bun\s+add|yarn\s+global\s+add)\s+(?:-g|--global)\s+clerk\b/.test(
        text,
      ) && !/\b(?:never|don't|do not)\b/i.test(text)
        ? 'Run the Clerk CLI through a package runner (`npx -y clerk@latest`), not a global install.'
        : undefined,
  },
  {
    id: 'clerk-cli-latest',
    check: (text) =>
      /\b(?:npx\s+(?:-y\s+)?|pnpm\s+dlx\s+|bunx\s+|yarn\s+dlx\s+)clerk(?![@\w/-])/.test(text)
        ? 'Name the CLI as `clerk@latest` so agents never run a stale cached version.'
        : undefined,
  },
]

/** Problems in `head` that `main` doesn't already have in an identical paragraph. */
export function lintPrompt(head: string, main?: string): LintFinding[] {
  const existing = new Set(
    (main ? paragraphs(main) : []).flatMap((paragraph) =>
      RULES.filter((rule) => rule.check(paragraph.text)).map(
        (rule) => `${rule.id}\n${paragraph.text.trim()}`,
      ),
    ),
  )
  return paragraphs(head).flatMap((paragraph) =>
    RULES.flatMap((rule) => {
      const message = rule.check(paragraph.text)
      if (!message || existing.has(`${rule.id}\n${paragraph.text.trim()}`)) return []
      return [{ rule: rule.id, line: paragraph.line, message }]
    }),
  )
}
