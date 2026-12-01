/**
 * Pre-merge prompt eval gate. The reusable workflow `.github/workflows/prompt-eval-gate.yml`
 * calls these subcommands; see `src/gate/README.md`.
 *
 *   bun src/gate/agent-runs/cli.ts prepare   --repo skills|docs --head-dir D --main-dir D --changed-files F --mode status|run [--scope smoke] [--versions F] [--baselines-dir D] --out D
 *   bun src/gate/agent-runs/cli.ts run-shard --plan F --shard JSON --out D [--claims-dir D]
 *   bun src/gate/agent-runs/cli.ts extend    --plan F --results-dir D
 *   bun src/gate/agent-runs/cli.ts decide    --plan F --results-dir D --out D --head-sha S --main-sha S
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { stripSkillFrontmatter } from '@/src/eval-prompt'
import { requireGatewayCredential } from '@/src/gateway'
import { GATE_MODELS, MAX_TRIALS } from './config'
import {
  baselineKey,
  cellKey,
  cellsToExtend,
  extensionShards,
  initialTrials,
  planCells,
  resultsFor,
  shardsFor,
  type Cell,
  type GateScope,
  type Shard,
  type TrialResult,
  type Versions,
} from './plan'
import { planPrompts, SKILLS_SETUP_PATH, type PromptPlan, type PromptRepo } from '../prompts'
import { runShard } from './run-shard'
import { judgeGate, renderSummary } from './verdict'

export type GatePlan = {
  repo: PromptRepo
  scope: GateScope
  prompts: PromptPlan
  cells: Cell[]
  versions?: Versions
  /** Reused `main` results, by cell key. */
  cached: TrialResult[]
  baselineKeys: Record<string, string>
}

const [command = '', ...rest] = Bun.argv.slice(2)
const { values } = parseArgs({
  args: rest,
  options: {
    repo: { type: 'string' },
    'head-dir': { type: 'string' },
    'main-dir': { type: 'string' },
    'changed-files': { type: 'string' },
    mode: { type: 'string', default: 'status' },
    scope: { type: 'string', default: 'full' },
    versions: { type: 'string' },
    'baselines-dir': { type: 'string' },
    out: { type: 'string' },
    plan: { type: 'string' },
    shard: { type: 'string' },
    'results-dir': { type: 'string' },
    'claims-dir': { type: 'string' },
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

/** Every trial result a run has produced so far, plus reused `main` results. */
function readResults(plan: GatePlan): TrialResult[] {
  const fresh = jsonFiles(required('results-dir')).flatMap(
    (file) => JSON.parse(readFileSync(file, 'utf8')) as TrialResult[],
  )
  return [...plan.cached, ...fresh]
}

function matrix(shards: Shard[]): string {
  return JSON.stringify({
    include: shards.map((shard) => ({ id: shard.id, shard: JSON.stringify(shard) })),
  })
}

async function skillsMainPrompt(): Promise<string | undefined> {
  const response = await fetch(
    `https://raw.githubusercontent.com/clerk/skills/main/${SKILLS_SETUP_PATH}`,
    { signal: AbortSignal.timeout(30_000) },
  )
  if (!response.ok) return undefined
  return stripSkillFrontmatter(await response.text())
}

function describeNoRun(prompts: PromptPlan): string {
  if (prompts.untested.length) {
    return `Changed prompts have no test cases yet: ${prompts.untested.map((file) => path.basename(file)).join(', ')}`.slice(
      0,
      140,
    )
  }
  if (prompts.upstream.length)
    return 'Shared prompt matches clerk/skills main, which its gate covers'
  if (prompts.unchanged.length) return 'Setup prompt text is unchanged from main'
  return 'No setup prompt changed'
}

async function prepare(): Promise<void> {
  const repo = required('repo') as PromptRepo
  if (repo !== 'skills' && repo !== 'docs') throw new Error('--repo must be skills or docs')
  const scope = values.scope as GateScope
  const changedFiles = readFileSync(required('changed-files'), 'utf8').split('\n').filter(Boolean)
  const headDir = required('head-dir')
  const mainDir = required('main-dir')
  const needsUpstream = repo === 'docs' && changedFiles.includes('clerk-docs/prompts/cli-setup.md')
  const prompts = planPrompts({
    repo,
    changedFiles,
    readHead: (file) => readOptional(headDir, file),
    readMain: (file) => readOptional(mainDir, file),
    skillsMainPrompt: needsUpstream ? await skillsMainPrompt() : undefined,
  })
  const out = required('out')
  await mkdir(out, { recursive: true })
  const cells = planCells(prompts.variants, scope)
  const plan: GatePlan = { repo, scope, prompts, cells, cached: [], baselineKeys: {} }

  if (!prompts.variants.length) {
    await writeFile(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2))
    await output({
      decision: 'skip',
      state: 'success',
      description: describeNoRun(prompts),
      matrix: matrix([]),
    })
    return
  }
  if (values.mode !== 'run') {
    await writeFile(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2))
    await output({
      decision: 'needs-run',
      state: 'pending',
      description:
        'Setup prompt changed. Add the run-prompt-eval label just before merge to run the gate.',
      matrix: matrix([]),
    })
    return
  }

  // The workflow resolves tool versions; the models are part of the harness.
  const versions: Versions = {
    ...(JSON.parse(readFileSync(required('versions'), 'utf8')) as Omit<Versions, 'models'>),
    models: { ...GATE_MODELS },
  }
  plan.versions = versions
  // Newest-first downloads mean the first file with the most trials for a key wins.
  const baselines = new Map<string, TrialResult[]>()
  for (const file of values['baselines-dir'] ? jsonFiles(values['baselines-dir']) : []) {
    const { key, results } = JSON.parse(readFileSync(file, 'utf8')) as {
      key: string
      results: TrialResult[]
    }
    if ((baselines.get(key)?.length ?? 0) < results.length) baselines.set(key, results)
  }
  for (const cell of cells) {
    const variant = prompts.variants.find((candidate) => candidate.id === cell.variant)!
    const key = baselineKey(cell, variant.main.sha256, versions)
    plan.baselineKeys[cellKey(cell)] = key
    // Stored results belong to the cell's test case, not to the variant id they ran under.
    plan.cached.push(...(baselines.get(key) ?? []).map((result) => ({ ...result, ...cell })))
  }
  const shards = shardsFor(cells, () => initialTrials(scope), plan.cached)
  await writeFile(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2))
  const reused = cells.filter((cell) => resultsFor(plan.cached, cell, 'main').length).length
  await output({
    decision: 'run',
    state: 'pending',
    description: `Running ${shards.length} jobs for ${cells.length} cells${reused ? ` (reusing main for ${reused})` : ''}`,
    matrix: matrix(shards),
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
  const runUrl = currentRunUrl()
  const results = await runShard({
    shard,
    variant,
    versions: plan.versions,
    outDir: out,
    claimsDir: values['claims-dir'] ? path.resolve(values['claims-dir']) : undefined,
    runUrl,
  })
  await mkdir(path.join(out, 'results'), { recursive: true })
  await writeFile(path.join(out, 'results', `${shard.id}.json`), JSON.stringify(results, null, 2))
}

async function extend(): Promise<void> {
  const plan = readPlan()
  const shards = extensionShards(plan.cells, readResults(plan), plan.scope)
  await output({ matrix: matrix(shards), count: String(shards.length) })
}

type ApiArtifact = { id: number; name: string }

/** Links each cell to the first transcript artifact of each side in this run, or the reused run. */
async function transcriptLinks(
  plan: GatePlan,
  results: readonly TrialResult[],
): Promise<Record<string, { pr?: string; main?: string }>> {
  const { GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SERVER_URL } = process.env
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
  const runUrl = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
  const link = (result: TrialResult | undefined) => {
    if (!result) return undefined
    const id = byName.get(`prompt-gate-trials-${result.shard}`)
    if (id) return `${runUrl}/artifacts/${id}`
    return result.runUrl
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
  const results = readResults(plan)
  // A cell that showed a failure should have MAX_TRIALS per side; any other, the initial count.
  const extended = new Set(cellsToExtend(plan.cells, results, plan.scope).map(cellKey))
  const verdict = judgeGate(plan.cells, results, (cell) =>
    extended.has(cellKey(cell)) ? MAX_TRIALS : initialTrials(plan.scope),
  )
  const out = required('out')
  await mkdir(path.join(out, 'baselines'), { recursive: true })
  for (const cell of plan.cells) {
    const main = resultsFor(results, cell, 'main')
    const key = plan.baselineKeys[cellKey(cell)]
    // Only fully completed `main` results are reusable; anything inconclusive reruns next time.
    if (!key || !main.length || main.some((result) => result.status !== 'completed')) continue
    await writeFile(
      path.join(out, 'baselines', `${key}.json`),
      JSON.stringify({ key, results: main.sort((a, b) => a.trial - b.trial) }, null, 2),
    )
  }
  const versions = plan.versions!
  const summary = renderSummary({
    verdict,
    variants: plan.prompts.variants,
    prompts: plan.prompts,
    versions,
    headSha: values['head-sha'] ?? '',
    mainSha: values['main-sha'] ?? '',
    runUrl: currentRunUrl() ?? '',
    links: await transcriptLinks(plan, results),
    reusedBaselines: plan.cells.filter((cell) => resultsFor(plan.cached, cell, 'main').length)
      .length,
  })
  await writeFile(path.join(out, 'summary.md'), summary)
  await writeFile(path.join(out, 'verdict.json'), JSON.stringify(verdict, null, 2))
  await output({
    outcome: verdict.outcome,
    state: verdict.outcome === 'pass' ? 'success' : 'failure',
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
  console.error(
    `Usage: bun src/gate/agent-runs/cli.ts <${Object.keys(commands).join('|')}> [options]`,
  )
  process.exit(1)
}
await run()
