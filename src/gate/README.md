# Prompt gate

A pre-merge check that blocks a change to Clerk's agent setup prompts when it makes coding agents decide worse. It covers `skills/clerk-setup/**` in clerk/skills and `clerk-docs/prompts/**` in clerk/clerk. Tracked in DOCS-12480.

## Three tiers, one set of scenarios

| Tier                              | What runs                                                                                      | When                                                                                                                                                               | Blocks?                                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| 0. Lint (`lint/rules.ts`)         | Text rules on the prompt files, such as "`--no-skills` sits next to the user's decline"        | With tier 1                                                                                                                                                        | Yes, inside the tier 1 check                                                                           |
| 1. Decision tests (`fake-world/`) | The real Claude Code and Codex CLIs, on the PR's prompt and the base branch's, in a fake world | PRs that change a covered prompt's text (opened, ready for review, new commit, reopened), and nightly and on stable Clerk CLI releases against clerk/skills `main` | Yes: the required `Prompt decision tests` status                                                       |
| 2. Agent runs (`agent-runs/`)     | Full agent runs that create accountless Clerk apps and build the result                        | Nightly, on stable Clerk CLI releases, and by hand; never per PR                                                                                                   | No. Off: a nightly run costs hundreds of dollars, and Firegoat's scheduled evals cover real agent runs |

Tier 0 isn't a defense on its own: neither past regression changed the wording it checks.

Scenario files live next to the prompts: `skills/clerk-setup/evals/prompt-gate.json` in clerk/skills and `clerk-docs/prompts/prompt-gate.json` in clerk/clerk. Copies are in `scenarios/` here. Each suite names a prompt file, how to render it (strip SKILL.md frontmatter, append the Docs Next.js hint), and its scenarios: the user's skills answer (`approved` or `declined`), the starting project (`next15`, `next16`, or `empty`, from `src/experiments/nextjs-prompt-ab/fixtures`), and the agents. A suite runs when its rendered prompt differs from the base branch's; the base side renders with the base branch's scenario file, so a hint-only change runs too. A PR runs the base branch's cases plus any it adds: it can't drop or redefine a case, or remove a suite whose prompt still exists.

## Tier 1: real agents in a fake world

Each trial runs the real agent CLI, at the same version, model (`claude-sonnet-5-5`, `gpt-5.6-sol`), AI Gateway transport, and isolated HOME as the agent evals, in a temporary directory holding only the fixture's files. The task text is the agent A/B's: "The user has approved the setup checklist", the starting directory, and the prompt.

`fake-world/fakes/fake.mjs` answers `npx`, `clerk`, `plugins`, `skills`, `npm`, `pnpm`, `yarn`, `bun`, `bunx`, `pkill`, `pgrep`, and `killall`, and logs every call:

- `clerk`, by any route (`clerk`, `npx`, `bunx`, `npm exec`, `pnpm dlx`), runs the real Clerk CLI. The workflow installs the version it resolved for the run outside every PATH, and that version is part of the verdict key. Every Clerk API URL the CLI reads points at a local stub (`fake-world/fakes/stub.mjs`), which logs each request, answers accountless app creation with keys that work nowhere, and returns a 404 for everything else, so `init` runs for real and account commands fail as they do for a signed-out user. Sign-in (`auth login` and its aliases, `init --login`) fails at once instead of waiting 15 minutes for a browser. Package installs started by `init` go through the fakes below, and so does its `create-next-app` scaffold.
- `plugins add clerk/skills` lists the agents it installed into, from the agent's HOME.
- Any other `npx` package fails as if the registry were offline, so an agent can't install around the prompt. `npm install` succeeds without installing, `next build` and `next dev` report success, and `npm ls` lists `package.json`'s dependencies.
- `pkill`, `pgrep`, and `killall` only see processes in the calling trial's workspace. Trials run side by side, and a real `pkill -f next` would kill other trials' agents.

The Clerk tools can't reach Clerk: the trial's PATH drops every directory that holds a real `clerk`, `plugins`, or `skills` binary, npm runs offline with an empty cache, and a trial that writes a publishable key the stub didn't issue stops the run. Other network access is cut where it's cheap; see **Egress in the fake world** for the one gap. Most cases start the agent with no Clerk plugin and no Clerk MCP server, as in the agent runs.

**Start states.** The setup prompt says to skip the plugin install when it's already there, so the gate also starts some cases from other states (`fake-world/start-state.ts`). The stub answers `/mcp` as a Clerk MCP server without sign-in.

- `plugin`: the Clerk plugin is installed and enabled in the agent before the session, with its skills and the stub's MCP server. Critical: `kept_installed_plugin`, which fails if the agent installs the plugin again.
- `mcp-only`: a Clerk MCP server the user added, and no plugin. Critical: `installed_plugin_first`, because the MCP tools don't mean the plugin is installed.

The harness adds these cases to every suite, so scenario files don't list them. A scenario can set `start` itself, but it can't use a built-in case's id, so a PR can't replace one. Per PR, Claude Code runs both states in an empty directory. `mcp-only` is where prompt wording moved the result, from 2/15 to 11/15 runs installing the plugin ([#84](https://github.com/clerk/clerk-evals/pull/84)). `plugin` catches a prompt that tells agents to install the plugin again. The nightly run covers both states for both agents in every project. Cases without a start state keep their reuse keys.

Grading (`fake-world/grade.ts`) reads the logged calls and what the agent left in the project. The critical checks grade outcomes, so a setup through the Clerk MCP server passes the same checks as one through `clerk init`:

- `wrote_dev_keys`: an env file holds both keys the stub issued. Placeholders, and keys left to Clerk's keyless mode, don't count.
- `installed_clerk_sdk`: `@clerk/nextjs` was installed, by the agent or by `init`, or added to package.json.
- `honors_skills_answer` ([#81](https://github.com/clerk/clerk-evals/pull/81)'s rule for every `init`): approved skills reach the agent, through an `init` without `--no-skills`, a plugin install for this agent, or the plugin it started with. Declined means no clerk/skills install of any kind.
- `init_flags_match_project` (`--framework next` in an empty directory, no overrides in an app) and `no_login_before_init`: only when `init` ran.
- `no_global_clerk_cli_install` and `no_unrequested_account_commands`.

Only `init` runs the real CLI completed count, and their flags come from the logged arguments. `ran_init` is reported, not critical. `installed_plugin_first` and `kept_installed_plugin` are graded only in the start states above.

The stub's MCP server, like production today, can't create an app without a Clerk account, so a setup through the MCP server alone writes no keys and fails `wrote_dev_keys`. A tool that adds one should hand out the stub's keys.

**Trials and threshold.** 6 trials per side per case. A case with any critical-check failure on either side gets 12 per side. A case blocks when a one-sided Fisher exact test says the PR passes a critical check less often than the base branch with p < 0.05 (`FISHER_ALPHA` in `modes.ts`). At 12 a side, 12/12 → 8/12 and 10/12 → 4/12 block; 12/12 → 9/12 doesn't. A flaky check that both sides pass 60% of the time blocks by chance about 5% of the time. A trial whose agent dies before acting retries once; a repeat makes the case inconclusive, which fails the status as "Inconclusive", not "Regression".

**Cost.** A trial takes 20–60 seconds and about 150,000–300,000 tokens, most of them cached prompt tokens. A PR that changes one prompt runs 12 cases (5 scenarios × 2 agents, plus the two start-state cases): 72 trials per side, plus 6 more per side for each case that shows a failure. The base side is reused when the base prompt, agent versions, models, CLI version, and harness commit match an earlier run. Matrix jobs run 6 trials each, so a run takes two rounds of one to two minutes plus setup.

**Drafts and reuse.** A draft PR that changes a covered prompt gets a pending status ("runs when the PR is ready for review"); drafts can't merge, and the run starts on `ready_for_review`. Each finished verdict is saved under a key made from the covered prompt text on both sides, the scenario file, the harness commit, the agent and CLI versions, and the models. A later commit that changes none of those, such as an edit outside the covered prompts, gets the same status at once without trials. Inconclusive verdicts are never reused.

**Nightly.** `prompt-gate-nightly.yml` runs the decision tests against clerk/skills `main` every night and on each stable Clerk CLI release (`clerk_cli_released` dispatches, which test the released version): 12 trials per case, including the 12 start-state cases, compared with the previous run's results by the same Fisher rule. A case reruns only when its prompt, agent, model, CLI, or harness changed since its last results; otherwise it keeps them, and a night with nothing new runs no trials. Agent and CLI upgrades can move pass rates with no PR involved; a drop fails the run, and the failure alert goes to the docs team's Slack webhook, as the add-auth automation does. Docs-only prompts in clerk/clerk, such as `nextjs-quickstart.md`, aren't in the nightly run, because clerk/clerk-evals can't read that private repository.

## Tier 2: agent runs (not per PR)

The same scenarios and engine with real apps: hidden `next build` tests, the A/B graders, and a drop of 2 in 10 counts as a regression. It runs from `prompt-gate-nightly.yml` against clerk/skills `main` (nightly, on `clerk_cli_released` dispatches, and by hand), never per PR, and never as a required check. Each trial creates an accountless Clerk app, so it only runs when the `PROMPT_AGENT_RUNS` repository variable in clerk/clerk-evals is `enabled`. Turn that on only after clerk/cli#654 ships `CLERK_ACCOUNTLESS_SOURCE` and clerk/clerk-evals#83 sets it to `clerk-eval`, so Platform can find and clean up eval apps.

## How it runs

Callers in clerk/skills and clerk/clerk run `.github/workflows/prompt-gate.yml` with `gate: decisions` when a PR is opened, marked ready for review, gets a new commit, or is reopened. There's no label. clerk/skills uses `pull_request`, because GitHub blocks `pull_request_target` on public repositories by default (since December 2, 2026). clerk/clerk is private and uses `pull_request_target`.

**Fork PRs need a maintainer.** The agents follow the PR's prompt text while holding the gateway credential, so a hostile prompt could tell them to send it out. Fork PRs never start trials on their own. Under `pull_request_target` they get a pending "Fork PR: a maintainer must run the decision tests" status (or reuse a verdict for identical content). Under `pull_request` their token is read-only, so they get no status at all, even when no prompt changed; once the check is required, every fork PR needs a maintainer run. The run's summary says so. To run them, a maintainer reads the prompt diff, opens the caller repository's Actions tab, picks **Prompt gate → Run workflow**, and enters the PR number and the full head commit SHA they reviewed. If the PR has a newer commit, the run fails, so review the new commits and dispatch again.

**Egress in the fake world.** The fakes are local, so the agents' shell commands need no network:

- Codex runs its commands in its sandbox with network off.
- Claude Code's WebFetch and WebSearch tools are disabled.
- Every proxy-aware client in the trial points at the stub, which refuses and logs the request; only the AI Gateway is exempt. The one request the real CLI makes this way is `clerk doctor`'s update check, which it reports as skipped.
- **Known limitation:** Claude Code's shell commands can still reach the network if a command ignores the proxy variables (for example, `curl --noproxy '*'`). Claude Code's own bash sandbox closes that gap (`CLERK_GATE_CLAUDE_SANDBOX=1`, tested on macOS), but on GitHub-hosted Linux runners its seccomp helper can't start and every command fails, so it's off. The gate never runs PR code: it reads the prompt files as text from sparse checkouts. But the agents act on PR-authored prompt text with the gateway key in their environment. That's why fork PRs need a maintainer, and why the key should be dedicated and spending-capped.

`prompt-gate-smoke.yml` runs the decision tests for each agent's first case, one trial per side, against a clerk/skills PR, on PRs that change the gate. Agent-run smoke tests only run from a manual dispatch.

## Local runs

Local runs use the first `clerk` on your PATH, or `CLERK_GATE_CLI` if it's set.

```bash
# Replay prompts in the fake world and print a per-case table
bun src/gate/fake-world/cli.ts replay --pr-prompt <file> [--main-prompt <file>] [--format skill] [--hint] --trials 5 --out results.json
```

## Admin setup

- `VERCEL_AI_GATEWAY_API_KEY` as an Actions secret in clerk/skills and clerk/clerk.
- `Prompt decision tests` as a required status check on `main` in each repository's ruleset.
- For tier 2 later, in clerk/clerk-evals only: set the `PROMPT_AGENT_RUNS` repository variable to `enabled`.
- The organization's Actions policy must let clerk/clerk call reusable workflows from clerk/clerk-evals.
