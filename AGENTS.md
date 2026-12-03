# Repository Guidelines

## Goals

This project is meant for Clerk to write publicly viewable evals. These evals test how LLMs perform at writing code using Clerk.

## For AI Agents (default context)

You are operating in a repository whose sole purpose is to evaluate how well LLMs write Clerk code. When a user asks for something like "create a new eval suite for the Waitlist feature", follow the steps below by default.

- Create a new evaluation folder under `src/evals/` using a concise kebab-case slug, e.g. `src/evals/waitlist/`.
- Inside that folder, add two files:
  - `PROMPT.md`: plain-English task and acceptance criteria. Be explicit about the framework (Next.js) and Clerk expectations.
  - `graders.ts`: export a `graders` object using `defineGraders(...)` where each grader returns `boolean`. Prefer deterministic code graders (`contains`, `matches`, `all`, `not`) over LLM judges (`judge()`). Only use `judge()` for semantic checks that can't be expressed as pattern matching.
- Register the new evaluation path in `src/config/evaluations.ts` by appending an entry with `framework`, `category`, and `path`.
- Validate locally:
  - `bun start --eval "<slug>" --smoke --debug` to test with one model
  - `bun start` to run full suite
- Style and structure:
  - Keep files TypeScript ESNext. Use the `@/*` path alias.
  - Lint changes: `bun run lint:fix` before committing.

See `docs/ADDING_EVALS.md` for a concrete, copy-pastable template and end-to-end checklist.

## Common Workflows

```bash
# Run all evals (baseline)
bun start

# Run single eval with debug
bun start --eval "auth/protect" --smoke --debug

# Run with MCP tools
bun start --mcp --model "claude-sonnet-5-5"

# Run with skills
bun start --skills --model "claude-sonnet-5-5"

# Full batch (cutoff-selected models, baseline + MCP, with retry)
./run-evals.sh

# Export to Braintrust
BRAINTRUST_API_KEY=sk-... bun report:braintrust
```

### Agent Evaluations (Multi-Agent)

Agent evals spawn CLI tools as child processes. Install them before running:

- [Claude Code](https://code.claude.com/docs/en/quickstart)
- [Codex CLI](https://developers.openai.com/codex/cli)

Set `VERCEL_AI_GATEWAY_API_KEY` in `.env`.

```bash
# Run agent evals with Claude Code
bun agent:claude --model claude-sonnet-5-5
bun agent:claude --model claude-sonnet-5-5 --eval add-auth --debug

# Run agent evals with Codex
bun agent:codex --model gpt-5.6-sol
bun agent:codex --model gpt-5.6-sol --eval add-auth --debug

# Multi-trial (3 runs per eval, pass@k metrics)
bun agent:claude --model claude-sonnet-5-5 --runs 3
bun agent:codex --model gpt-5.6-sol --runs 3

# With skills or MCP
bun agent:claude --model claude-sonnet-5-5 --skills
bun agent:claude --model claude-sonnet-5-5 --skills --mcp

# Cross-agent leaderboard export
bun export:leaderboard
bun export:leaderboard --since 2026-03-20
```

## Project Structure & Module Organization

`src/index.ts` wires providers, runners, reporters, and every folder under `src/evals`. Keep each evaluation in its own directory with `PROMPT.md`, `graders.ts`, and any fixtures it needs. Use descriptive, numeric-free slugs like `src/evals/new-eval`. Runner logic lives in `src/runners`, shared provider clients in `src/providers`, scoring helpers in `src/scorers`, and reusable utilities in `src/utils`. Diagrams intended for contributor onboarding belong in `docs/`, while transient artifacts like `scores.json` stay gitignored at the root.

`src/evals/add-auth` is an intentional exception: its prompt comes from the immutable `clerk/skills` commit set by `CLERK_SKILLS_SHA` (or `clerk/skills` `main`, resolved once per run when it's unset), not a local `PROMPT.md`. `.github/workflows/add-auth-automation.yml` compares agent baseline and exact-SHA Skills runs on skills dispatch, stable CLI release dispatch, or a manual run. CLI release events must match the npm `clerk@latest` version; a superseded release skips quietly, and repeated source versions skip unless a manual run is forced. Do not treat a lower completed score as a workflow failure.

`src/experiments/nextjs-prompt-ab` is a separate, manual experiment. It compares the dedicated Next.js and shared Docs prompt files from one pinned `clerk/clerk` commit; it does not use the add-auth baseline/Skills workflow. Agent runs use disposable workspaces and homes. The runner preserves accountless app claim files and trial transcripts in restricted, git-ignored directories; `--keep-workspaces` retains workspaces for the optional `browser-check/` Playwright flow. Never run its model-backed trials merely to verify a code change; use its tests and `--dry-run` first.

`src/gate` is the pre-merge prompt gate for `skills/clerk-setup/**` in clerk/skills and `clerk-docs/prompts/**` in clerk/clerk. Those repositories call `.github/workflows/prompt-gate.yml` on every PR. Tier 1 (`src/gate/fake-world`) runs the real Claude Code and Codex CLIs on the PR's prompt and the base branch's in a fake world: logged fake `npx` and `plugins`, and the real `clerk` CLI against a local API stub, so it creates no Clerk apps; tier 2 (`src/gate/agent-runs`) creates real apps and stays disabled. See `src/gate/README.md`. Verify gate changes with `bun test src/gate` first; fake-world replays (`bun src/gate/fake-world/cli.ts replay`) spend model credits but create no apps.

## Environment Setup & Secrets

This project requires Bun `>=1.3.14`. Install dependencies with `bun install`, then copy `.env.example` to `.env` and populate `VERCEL_AI_GATEWAY_API_KEY`. Avoid checking secrets into version control; reference them through `process.env` only.

For MCP evaluations, the runner connects to `https://mcp.clerk.com/mcp` by default. Override with `MCP_SERVER_URL_OVERRIDE` for local testing.

## Build, Test, and Development Commands

`bun start` runs the full evaluation suite and writes reporter output to the console and `scores.json`. Target a single evaluation with `bun start --eval "auth/routes"`, and add `--debug` to capture prompts, responses, and grader decisions. Use `--smoke` to run just one task for quick iteration. Lint and format with `bun run lint`, `bun run lint:fix`, and `bun run format`;

### MCP Evaluations

Run evaluations with MCP tool support using `bun start:mcp`. Connects to `https://mcp.clerk.com/mcp` by default (zero-config):

```bash
# Production MCP server (default)
bun start:mcp

# Local MCP server override
MCP_SERVER_URL_OVERRIDE=http://localhost:8787/mcp bun start:mcp

# Filter by model or eval
bun start:mcp --model "Sonnet" --eval "organizations" --debug
```

Tools are discovered dynamically via the MCP protocol. The system prompt is identical to the baseline runner.

## Coding Style & Naming Conventions

All source files are TypeScript ESNext modules; rely on `bun run lint:fix` to apply lint fixes and formatting. Respect the `@/*` path alias defined in `tsconfig.json`, and prefer top-level async functions with explicit `Promise` return types. Export plain objects for registries (`providers`, `graders`, `reporters`) and keep filenames lowercase with hyphens to match existing patterns (`main.ts`, `file.ts`).

## Testing Guidelines

Each evaluation’s `graders.ts` must export a `graders` object keyed by descriptive test names; ensure grader functions are idempotent and return booleans. When adding new graders, run `bun start` to validate the full suite and `bun run start:eval <path>` to iterate quickly. Include human-readable acceptance criteria in `PROMPT.md`, and update or add fixtures when graders parse structured output.

## Commit & Pull Request Guidelines

Follow the existing history’s imperative style with concise subjects and optional PR references, e.g., `add webhook grader (#23)`. Group related updates into a single commit, and re-run `bun run lint` plus the relevant evaluation commands before opening a PR. Provide pull requests with a short summary, linked issues, and sample score output or debug logs whenever behavior changes.
