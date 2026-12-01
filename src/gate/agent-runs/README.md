# Prompt eval gate

A pre-merge check that blocks a change to Clerk's agent setup prompts when it makes coding agents do worse. It covers `skills/clerk-setup/**` in clerk/skills and `clerk-docs/prompts/**` in clerk/clerk. Tracked in DOCS-12480.

## How it runs

Each covered repository has a thin caller workflow on `pull_request_target` that calls `.github/workflows/prompt-eval-gate.yml` from this repository. The reusable workflow posts a `Prompt eval gate` commit status on the PR's head commit:

| PR                                                                                                          | Status                                                            |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| No covered file changed                                                                                     | success: "No setup prompt changed" (no checkout, a few seconds)   |
| Covered files changed, but the tested prompt text is identical to the base branch                           | success                                                           |
| clerk/clerk's `cli-setup.md` matches clerk/skills `main`'s `SKILL.md` body (the skills-registry refresh PR) | success: the clerk/skills gate covers that text                   |
| Only prompts without test cases changed (Android, iOS, migrations)                                          | success, listed as untested                                       |
| A tested prompt changed and the gate hasn't run on this commit                                              | pending: add the `run-prompt-eval` label                          |
| A maintainer added `run-prompt-eval`                                                                        | pending while it runs, then success or failure, plus a PR comment |

The label is consumed when the run starts, so adding it again reruns the gate. A new commit gets a fresh pending status and cancels a running gate, so a result never applies to a commit it didn't test. Neither repository uses GitHub merge queue; if one adopts it, the same workflow can run on `merge_group` instead of the label.

## What it compares

The PR's prompt against the base branch's, in the same run, on the same Clerk CLI (`clerk@latest`, checked at the start and end of every job), agent versions, and models.

- **Prompts:** clerk/skills' `SKILL.md` without frontmatter; clerk/clerk's `cli-setup.md` with the Next.js quickstart hint appended (as the Docs Next.js card ships it) and `nextjs-quickstart.md` as-is.
- **Cells (12 per changed prompt):** Claude Code (`claude-sonnet-5-5`) and Codex (`gpt-5.6-sol`) × the A/B fixtures in `src/experiments/nextjs-prompt-ab/fixtures` (Next.js 15, Next.js 16, an empty directory) × skills approved (`SKILLS_APPROVED_EVAL_CONTEXT`) or declined (`ADD_AUTH_EVAL_CONTEXT`).
- **Critical checks:** the A/B harness's `CRITICAL_CHECKS`. `appropriate_init_flags` grades the cell's skills answer (`src/gate/agent-runs/graders/`).
- **Trials:** 3 per side per cell. A cell where any critical check fails on either side gets more trials on both sides, up to 10.
- **Blocks when** a critical check passes at least 2 fewer times out of 10 on the PR than on the base branch (`BLOCKING_DEFICIT` in `config.ts`; rates are compared when trial counts differ). A 1-trial drop shows as a warning.
- **Infrastructure errors** (any runner error except an agent timeout, including the CLI's "Could not set up development keys") retry once. A repeat makes the cell inconclusive, and so does a crashed job; the status then fails with "Inconclusive", not "Regression". Timeouts count as failed trials.
- **Reuse:** the base branch's results are saved as the `prompt-gate-main-results` artifact (30 days), keyed by the base prompt's hash, cell, CLI version, agent versions, models, and this repository's commit. A later PR on the same base prompt and versions reruns only its own side.

Matrix jobs run two trials each, so a run takes roughly two rounds of agent time. Transcripts are redacted (`redact.ts`: Clerk secret keys, claim links and tokens, gateway keys) and uploaded per job for 14 days, because clerk/skills is public. CI never keeps claim files.

## App creation

Every trial creates an accountless Clerk app: 36 per changed prompt when the base results are reused, 72 when they aren't, and up to 240 when every cell needs extra trials. These share the app-creation rate limit. Once clerk/cli ships `CLERK_ACCOUNTLESS_SOURCE`, set it to `cli-eval` in `buildAgentEnvironment()` (`src/runners/agents/shared.ts`) so Platform can find and clean up eval apps.

## Admin setup

- Add `VERCEL_AI_GATEWAY_API_KEY` as an Actions secret in clerk/skills and clerk/clerk. Prefer a dedicated, budget-capped key: the agents see prompt text from the PR, so a malicious prompt could try to read the environment.
- Create the `run-prompt-eval` label in both repositories. Only people with triage access can add labels.
- Make `Prompt eval gate` a required status check on `main` in each repository's ruleset.
- Make sure the organization's Actions policy lets clerk/clerk call reusable workflows from clerk/clerk-evals.

## Local runs

```bash
# Plan from two directories that hold the PR's and the base branch's prompt files
bun src/gate/agent-runs/cli.ts prepare --repo skills --head-dir <pr> --main-dir <base> --changed-files <list> --mode run --scope smoke --versions <versions.json> --out <dir>
# Run one shard from the plan's matrix; keep claim files (credentials) in a git-ignored directory
bun src/gate/agent-runs/cli.ts run-shard --plan <dir>/plan.json --shard '<shard json>' --out prompt-gate-out/pr --claims-dir prompt-gate-claims
bun src/gate/agent-runs/cli.ts decide --plan <dir>/plan.json --results-dir prompt-gate-out --out <dir>
```

`versions.json` holds `cliVersion`, `agentVersions`, and `harnessSha`. The smoke workflow (`prompt-eval-gate-smoke.yml`) runs one cell with one trial per side against a clerk/skills PR and posts nothing.
