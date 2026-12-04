/**
 * The prompt gate's steps, called by `.github/workflows/prompt-gate.yml`. See src/gate/README.md.
 *
 *   bun src/gate/cli.ts prepare   --gate decisions|agent-runs --repo skills|docs --head-dir D --main-dir D [--scope smoke|nightly] --versions F [--baselines-dir D] --out D
 *   bun src/gate/cli.ts run-shard --plan F --shard JSON --out D [--claims-dir D]
 *   bun src/gate/cli.ts extend    --plan F --results-dir D
 *   bun src/gate/cli.ts decide    --plan F --results-dir D --out D --head-sha S --main-sha S
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { stripSkillFrontmatter } from '@/src/eval-prompt'
import { requireGatewayCredential } from '@/src/gateway'
import { MODELS, MODES, type Mode, type ModeName } from './modes'
import {
  baselineKey,
  cellKey,
  nightlyKey,
  verdictKey,
  cellsToExtend,
  extensionShards,
  initialTrials,
  planCells,
  resultsFor,
  shardsFor,
  splitNightlyCells,
  type Baseline,
  type Cell,
  type GateScope,
  type Shard,
  type TrialResult,
  type Versions,
} from './plan'
import { DOCS_SHARED_PATH, nightlyVariants, planPrompts, type PromptPlan } from './prompts'
import { runShard } from './run-shard'
import {
  mergeScenarioFiles,
  parseScenarioFile,
  withStartStates,
  SCENARIO_FILES,
  suitePromptPath,
  type PromptRepo,
  type ScenarioFile,
} from './scenarios'
import { judgeGate, renderSummary } from './verdict'

export type GatePlan = {
  gate: ModeName
  repo: PromptRepo
  scope: GateScope
  scenarios: ScenarioFile
  prompts: PromptPlan
  cells: Cell[]
  versions?: Versions
  /** Reused base-branch results. */
  cached: TrialResult[]
  baselineKeys: Record<string, string>
  /** Nightly runs: what produced each planned case's results, stored with its baseline. */
  fingerprints?: Record<string, string>
  /** Nightly runs: unchanged cases' last results, stored again so they stay reusable. */
  carried?: Baseline[]
}

const [command = '', ...rest] = Bun.argv.slice(2)
const { values } = parseArgs({
  args: rest,
  options: {
    gate: { type: 'string', default: 'decisions' },
    repo: { type: 'string' },
    'head-dir': { type: 'string' },
    'main-dir': { type: 'string' },
    scope: { type: 'string', default: 'full' },
    versions: { type: 'string' },
    'baselines-dir': { type: 'string' },
    out: { type: 'string' },
    plan: { type: 'string' },
    shard: { type: 'string' },
    'results-dir': { type: 'string' },
    'claims-dir': { type: 'string' },
    'fallback-scenarios': { type: 'string' },
    'head-sha': { type: 'string', default: '' },
    'main-sha': { type: 'string', default: '' },
  },
  strict: true,
})

function required(name: keyof typeof values): string {
  const value = values[name]
  if (typeof value !== 'string' || !value) throw new Error(`--${name} is required`)
  return value
}

async function output(entries: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries(entries)) console.log(`${key}=${value}`)
  if (!process.env.GITHUB_OUTPUT) return
  await appendFile(
    process.env.GITHUB_OUTPUT,
    Object.entries(entries)
      .map(([key, value]) =>
        value.includes('\n') ? `${key}<<__GATE__\n${value}\n__GATE__\n` : `${key}=${value}\n`,
      )
      .join(''),
  )
}

function readOptional(root: string, file: string): string | undefined {
  const full = path.join(root, file)
  return existsSync(full) ? readFileSync(full, 'utf8') : undefined
}

function jsonFiles(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory).flatMap((entry) => {
    const full = path.join(directory, entry)
    if (statSync(full).isDirectory()) return jsonFiles(full)
    return entry.endsWith('.json') ? [full] : []
  })
}

function readPlan(): GatePlan {
  return JSON.parse(readFileSync(required('plan'), 'utf8')) as GatePlan
}

function modeOf(plan: Pick<GatePlan, 'gate'>): Mode {
  return MODES[plan.gate]
}

/** Every trial result a run has produced so far, plus reused base results. */
function readResults(plan: GatePlan): TrialResult[] {
  const fresh = jsonFiles(required('results-dir')).flatMap(
    (file) => JSON.parse(readFileSync(file, 'utf8')) as TrialResult[],
  )
  return [...plan.cached, ...fresh]
}

function matrix(shards: Shard[]): string {
  return JSON.stringify({
    include: shards.map((shard) => ({
      id: shard.id,
      agent: shard.agent,
      shard: JSON.stringify(shard),
    })),
  })
}

async function skillsMainPrompt(): Promise<string | undefined> {
  const response = await fetch(
    'https://raw.githubusercontent.com/clerk/skills/main/skills/clerk-setup/SKILL.md',
    {
      signal: AbortSignal.timeout(30_000),
    },
  )
  return response.ok ? stripSkillFrontmatter(await response.text()) : undefined
}

function describeNoRun(prompts: PromptPlan): string {
  if (prompts.lint.length)
    return `Prompt lint: ${prompts.lint.length} problem(s). See the run summary.`
  if (prompts.upstream.length)
    return 'Shared prompt matches clerk/skills main, which its gate covers'
  if (prompts.unchanged.length) return 'Setup prompt text is unchanged from main'
  return 'No setup prompt text changed'
}

async function prepare(): Promise<void> {
  const mode = MODES[values.gate as ModeName]
  if (!mode) throw new Error('--gate must be decisions or agent-runs')
  const repo = required('repo') as PromptRepo
  if (!(repo in SCENARIO_FILES)) throw new Error('--repo must be skills or docs')
  const scope = values.scope as GateScope
  const headDir = required('head-dir')
  const mainDir = required('main-dir')
  const out = required('out')
  await mkdir(out, { recursive: true })
  // The base branch's cases always run, so a PR can't drop the case its prompt change breaks,
  // or skip the gate by deleting the scenario file.
  const mainScenarioText =
    scope === 'nightly' ? undefined : readOptional(mainDir, SCENARIO_FILES[repo])
  // Smoke tests can run against a PR that predates its repository's scenario file.
  const fallback = values['fallback-scenarios']
  const scenarioText =
    readOptional(headDir, SCENARIO_FILES[repo]) ??
    mainScenarioText ??
    (fallback ? readFileSync(fallback, 'utf8') : undefined)
  if (!scenarioText) {
    await output({
      decision: 'skip',
      state: 'success',
      description: `No ${SCENARIO_FILES[repo]} in this repository yet`,
      matrix: matrix([]),
    })
    return
  }
  const headScenarios = parseScenarioFile(scenarioText)
  const mainScenarios = mainScenarioText ? parseScenarioFile(mainScenarioText) : undefined
  // Start-state cases come from the harness, so callers' scenario files don't list them.
  const scenarios = withStartStates(
    mergeScenarioFiles(
      headScenarios,
      mainScenarios,
      (suite) => readOptional(headDir, suitePromptPath(SCENARIO_FILES[repo], suite)) !== undefined,
    ),
    mode.name,
    scope,
  )
  const sharedChanged =
    repo === 'docs' &&
    readOptional(headDir, DOCS_SHARED_PATH) !== readOptional(mainDir, DOCS_SHARED_PATH)
  const prompts =
    scope === 'nightly'
      ? {
          variants: nightlyVariants({
            repo,
            scenarios,
            read: (file) => readOptional(mainDir, file),
          }),
          unchanged: [],
          upstream: [],
          added: [],
          lint: [],
        }
      : planPrompts({
          repo,
          scenarios,
          mainScenarios,
          readHead: (file) => readOptional(headDir, file),
          readMain: (file) => readOptional(mainDir, file),
          skillsMainPrompt: sharedChanged ? await skillsMainPrompt() : undefined,
        })
  const cells = planCells(prompts.variants, scenarios, scope)
  const plan: GatePlan = {
    gate: mode.name,
    repo,
    scope,
    scenarios,
    prompts,
    cells,
    cached: [],
    baselineKeys: {},
  }
  // Tier 0: lint blocks on its own, whether or not any prompt needs trials.
  const lintState = prompts.lint.length && mode.name === 'decisions' ? 'failure' : 'success'
  if (!prompts.variants.length) {
    await writeFile(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2))
    await output({
      decision: 'skip',
      state: lintState,
      description: describeNoRun(prompts),
      matrix: matrix([]),
    })
    return
  }
  // The workflow resolves tool versions; the models are part of the harness.
  const versions: Versions = {
    ...(JSON.parse(readFileSync(required('versions'), 'utf8')) as Omit<Versions, 'models'>),
    models: { ...MODELS },
  }
  plan.versions = versions
  // Newest-first downloads mean the first file with the most trials for a key wins.
  const baselines = new Map<string, Baseline>()
  for (const file of values['baselines-dir'] ? jsonFiles(values['baselines-dir']) : []) {
    const baseline = JSON.parse(readFileSync(file, 'utf8')) as Baseline
    if ((baselines.get(baseline.key)?.results.length ?? 0) < baseline.results.length)
      baselines.set(baseline.key, baseline)
  }
  if (scope === 'nightly') {
    const fingerprintOf = (cell: Cell) =>
      baselineKey(
        mode,
        cell,
        prompts.variants.find((candidate) => candidate.id === cell.variant)!.main.sha256,
        versions,
      )
    const { run, carried } = splitNightlyCells(
      cells,
      baselines,
      (cell) =>
        nightlyKey(
          mode,
          cell,
          prompts.variants.find((candidate) => candidate.id === cell.variant)!.path,
        ),
      fingerprintOf,
    )
    plan.cells = run
    plan.carried = carried
    plan.fingerprints = Object.fromEntries(run.map((cell) => [cellKey(cell), fingerprintOf(cell)]))
    if (!run.length) {
      await writeFile(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2))
      await output({
        decision: 'skip',
        state: 'success',
        description: 'No prompt, agent, model, CLI, or harness change since the last nightly run',
        matrix: matrix([]),
      })
      return
    }
  }
  for (const cell of plan.cells) {
    const variant = prompts.variants.find((candidate) => candidate.id === cell.variant)!
    const key =
      scope === 'nightly'
        ? nightlyKey(mode, cell, variant.path)
        : baselineKey(mode, cell, variant.main.sha256, versions)
    plan.baselineKeys[cellKey(cell)] = key
    // Stored results belong to the test case, not to the variant id or scenario id they ran under.
    plan.cached.push(
      ...(baselines.get(key)?.results ?? []).map((result) => ({ ...result, ...cell })),
    )
  }
  const shards = shardsFor(mode, plan.cells, () => initialTrials(mode, scope), plan.cached)
  await writeFile(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2))
  const reused = plan.cells.filter((cell) => resultsFor(plan.cached, cell, 'main').length).length
  await output({
    decision: 'run',
    state: 'pending',
    description: `Running ${plan.cells.length} cases in ${shards.length} jobs${reused ? ` (reusing main for ${reused})` : ''}`,
    matrix: matrix(shards),
    verdict_key:
      scope === 'full'
        ? verdictKey({
            mode,
            variants: prompts.variants,
            scenarioFile: JSON.stringify({ scenarios, mainScenarios }),
            lint: prompts.lint,
            versions,
          })
        : '',
  })
}

function currentRunUrl(): string | undefined {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env
  return GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
    ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
    : undefined
}

async function runShardCommand(): Promise<void> {
  requireGatewayCredential()
  const plan = readPlan()
  const shard = JSON.parse(required('shard')) as Shard
  const variant = plan.prompts.variants.find((candidate) => candidate.id === shard.variant)
  if (!variant || !plan.versions) throw new Error(`Plan has no prompt or versions for ${shard.id}`)
  const out = required('out')
  const results = await runShard({
    mode: modeOf(plan),
    shard,
    variant,
    versions: plan.versions,
    outDir: out,
    claimsDir: values['claims-dir'] ? path.resolve(values['claims-dir']) : undefined,
    runUrl: currentRunUrl(),
  })
  await mkdir(path.join(out, 'results'), { recursive: true })
  await writeFile(path.join(out, 'results', `${shard.id}.json`), JSON.stringify(results, null, 2))
}

async function extend(): Promise<void> {
  const plan = readPlan()
  const shards = extensionShards(modeOf(plan), plan.cells, readResults(plan), plan.scope)
  await output({ matrix: matrix(shards), count: String(shards.length) })
}

type ApiArtifact = { id: number; name: string }

/** Links each case to the first transcript artifact of each side in this run, or the reused run. */
async function transcriptLinks(
  plan: GatePlan,
  results: readonly TrialResult[],
): Promise<Record<string, { pr?: string; main?: string }>> {
  const { GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env
  const byName = new Map<string, number>()
  if (GH_TOKEN && GITHUB_REPOSITORY && GITHUB_RUN_ID) {
    for (let page = 1; page <= 10; page++) {
      const response = await fetch(
        `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/artifacts?per_page=100&page=${page}`,
        { headers: { authorization: `Bearer ${GH_TOKEN}`, accept: 'application/vnd.github+json' } },
      )
      if (!response.ok) break
      const { artifacts } = (await response.json()) as { artifacts: ApiArtifact[] }
      for (const artifact of artifacts) byName.set(artifact.name, artifact.id)
      if (artifacts.length < 100) break
    }
  }
  const runUrl = currentRunUrl()
  const link = (result: TrialResult | undefined) => {
    if (!result) return undefined
    const id = byName.get(`prompt-gate-trials-${result.shard}`)
    return id && runUrl ? `${runUrl}/artifacts/${id}` : result.runUrl
  }
  return Object.fromEntries(
    plan.cells.map((cell) => [
      cellKey(cell),
      {
        pr: link(resultsFor(results, cell, 'pr')[0]),
        main: link(
          resultsFor(results, cell, 'main').find((result) =>
            byName.has(`prompt-gate-trials-${result.shard}`),
          ) ?? resultsFor(results, cell, 'main')[0],
        ),
      },
    ]),
  )
}

async function decide(): Promise<void> {
  const plan = readPlan()
  const mode = modeOf(plan)
  const results = readResults(plan)
  // A case that showed a failure should have maxTrials per side; any other, the initial count.
  const extended = new Set(cellsToExtend(mode, plan.cells, results, plan.scope).map(cellKey))
  const lintProblems = mode.name === 'decisions' ? plan.prompts.lint.length : 0
  const verdict = judgeGate(
    mode,
    plan.cells,
    results,
    (cell) => (extended.has(cellKey(cell)) ? mode.maxTrials : initialTrials(mode, plan.scope)),
    lintProblems,
  )
  const out = required('out')
  await mkdir(path.join(out, 'baselines'), { recursive: true })
  for (const cell of plan.cells) {
    // A nightly run's own results are the next night's baseline.
    const main =
      plan.scope === 'nightly'
        ? resultsFor(results, cell, 'pr').map((result) => ({ ...result, side: 'main' as const }))
        : resultsFor(results, cell, 'main')
    const key = plan.baselineKeys[cellKey(cell)]
    // Only fully completed base results are reusable; anything inconclusive reruns next time.
    if (!key || !main.length || main.some((result) => result.status !== 'completed')) continue
    const baseline: Baseline = {
      key,
      fingerprint: plan.fingerprints?.[cellKey(cell)],
      results: main.sort((a, b) => a.trial - b.trial),
    }
    await writeFile(path.join(out, 'baselines', `${key}.json`), JSON.stringify(baseline, null, 2))
  }
  for (const baseline of plan.carried ?? []) {
    await writeFile(
      path.join(out, 'baselines', `${baseline.key}.json`),
      JSON.stringify(baseline, null, 2),
    )
  }
  const summary = renderSummary({
    mode,
    verdict,
    variants: plan.prompts.variants,
    prompts: plan.prompts,
    versions: plan.versions!,
    headSha: values['head-sha'] ?? '',
    mainSha: values['main-sha'] ?? '',
    runUrl: currentRunUrl() ?? '',
    links: await transcriptLinks(plan, results),
    reusedBaselines: plan.cells.filter((cell) => resultsFor(plan.cached, cell, 'main').length)
      .length,
  })
  const completed = results.filter(
    (result) => result.status === 'completed' && !plan.cached.includes(result),
  )
  const tokens = completed.reduce((sum, result) => sum + (result.tokens ?? 0), 0)
  await writeFile(path.join(out, 'summary.md'), summary)
  const state = verdict.outcome === 'pass' ? 'success' : 'failure'
  // Inconclusive verdicts depend on luck, not content, so only the others are reused.
  const reusable = verdict.outcome !== 'inconclusive'
  await writeFile(
    path.join(out, 'verdict.json'),
    JSON.stringify({ ...verdict, state, reusable, trials: completed.length, tokens }, null, 2),
  )
  await output({
    outcome: verdict.outcome,
    state,
    reusable: String(reusable),
    trials: String(completed.length),
    tokens: String(tokens),
    description: verdict.description,
  })
}

const commands: Record<string, () => Promise<void>> = {
  prepare,
  'run-shard': runShardCommand,
  extend,
  decide,
}
const run = commands[command]
if (!run) {
  console.error(`Usage: bun src/gate/cli.ts <${Object.keys(commands).join('|')}> [options]`)
  process.exit(1)
}
await run()
