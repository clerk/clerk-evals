/**
 * Shared utilities for agent-based evaluation runners.
 */
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { spawn } from 'node:child_process'
import { createSkillsClaudeMd } from '@/src/config/skills'
import { loadEvaluationPrompt } from '@/src/eval-prompt'
import {
  getGatewayCredential,
  VERCEL_AI_GATEWAY_KEY_ENV,
  VERCEL_AI_GATEWAY_OPENAI_URL,
  VERCEL_AI_GATEWAY_URL,
} from '@/src/gateway'
import type {
  AgentExecResult,
  AgentMCPConfig,
  AgentType,
  ResolvedAgentVerificationConfig,
} from '@/src/interfaces/agent'
import type { Graders } from '@/src/graders'
import { computeScore, runGraders } from '@/src/runners/shared'

/**
 * Default timeout for agent execution (10 minutes).
 */
export const DEFAULT_AGENT_TIMEOUT = 600_000
export const AGENT_KILL_GRACE = 5_000
const DEFAULT_HIDDEN_VERIFICATION_TIMEOUT = 120_000
const MAX_HIDDEN_VERIFICATION_OUTPUT = 100_000

/**
 * MCP config template for Claude Code.
 * Uses Streamable HTTP transport to connect to Clerk MCP server.
 */
export function buildMCPConfig(serverUrl: string): object {
  return {
    mcpServers: {
      clerk: {
        type: 'url',
        url: serverUrl,
      },
    },
  }
}

/**
 * Creates a temporary .mcp.json file for Claude Code.
 * Returns the path to the created file.
 */
export async function createTempMCPConfig(
  workDir: string,
  mcpConfig: AgentMCPConfig,
): Promise<string> {
  const configPath = path.join(workDir, '.mcp.json')
  const config = buildMCPConfig(mcpConfig.serverUrl)
  await fs.writeFile(configPath, JSON.stringify(config, null, 2))
  return configPath
}

/**
 * Removes the temporary MCP config file.
 */
export async function cleanupTempMCPConfig(configPath: string): Promise<void> {
  try {
    await fs.unlink(configPath)
  } catch {
    // Ignore errors if file doesn't exist
  }
}

/**
 * Loads an evaluation prompt from its configured source.
 */
export async function loadPrompt(evalPath: string): Promise<string> {
  return loadEvaluationPrompt(evalPath)
}

/**
 * Builds the full prompt for an agent from the eval prompt.
 */
export async function buildAgentPrompt(evalPath: string, promptOverride?: string): Promise<string> {
  const evalPrompt = promptOverride ?? (await loadPrompt(evalPath))
  return `Do not ask clarifying questions. Complete the task with the information provided.\n\n---\n\n${evalPrompt}`
}

/**
 * Creates a temporary working directory for agent execution.
 */
export async function createTempWorkDir(suffix?: string): Promise<string> {
  const prefix = suffix ? `clerk-evals-${suffix}-` : 'clerk-evals-'
  return fs.mkdtemp(path.join(tmpdir(), prefix))
}

/**
 * Package caches shared by every agent run. They hold downloaded packages,
 * never skills or agent config, so sharing them keeps `npx -y clerk@latest`
 * and installs from refetching on each run without breaking HOME isolation.
 */
export const AGENT_PACKAGE_CACHE_DIR = path.join(tmpdir(), 'clerk-evals-package-cache')

/**
 * Creates an empty HOME for one agent run so globally installed skills,
 * plugins, and config on the host (~/.claude, ~/.agents, ~/.codex) can't
 * leak into the run, and anything the agent installs globally stays scoped
 * to that run.
 */
export async function createTempHomeDir(suffix?: string): Promise<string> {
  return createTempWorkDir(suffix ? `${suffix}-home` : 'home')
}

/**
 * Cleans up temporary working directory.
 */
export async function cleanupTempWorkDir(workDir: string): Promise<void> {
  try {
    await fs.rm(workDir, { recursive: true, force: true })
  } catch {
    // Ignore cleanup errors
  }
}

/** Copy the workspace before MCP and skill setup so their files stay as overlays. */
export async function copyWorkspace(workDir: string, workspacePath: string): Promise<void> {
  await fs.cp(workspacePath, workDir, { recursive: true, force: true })
}

const SNAPSHOT_EXCLUSIONS = new Set([
  '.git',
  '.mcp.json',
  '.skills',
  'AGENTS.md',
  'bun.lock',
  'bun.lockb',
  'CLAUDE.md',
  'node_modules',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
])
const MAX_SNAPSHOT_FILES = 200
const MAX_SNAPSHOT_BYTES = 1_000_000

export async function snapshotWorkDir(workDir: string): Promise<string> {
  const files: Array<{ path: string; content: string }> = []
  let totalBytes = 0

  async function walk(directory: string, relativeDir = ''): Promise<void> {
    if (files.length >= MAX_SNAPSHOT_FILES || totalBytes >= MAX_SNAPSHOT_BYTES) return
    const entries = await fs.readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (files.length >= MAX_SNAPSHOT_FILES || totalBytes >= MAX_SNAPSHOT_BYTES) return
      // Agent CLIs may write credentials or global skills into hidden home directories.
      if (SNAPSHOT_EXCLUSIONS.has(entry.name) || entry.name.startsWith('.')) continue

      const absolutePath = path.join(directory, entry.name)
      const relativePath = path.join(relativeDir, entry.name)
      if (entry.isDirectory()) {
        await walk(absolutePath, relativePath)
        continue
      }
      if (!entry.isFile()) continue

      const buffer = await fs.readFile(absolutePath)
      if (
        buffer.length > 256_000 ||
        totalBytes + buffer.length > MAX_SNAPSHOT_BYTES ||
        buffer.includes(0)
      ) {
        continue
      }
      files.push({ path: relativePath, content: buffer.toString('utf8') })
      totalBytes += buffer.length
    }
  }

  await walk(workDir)
  return files.map((file) => `### ${file.path}\n\n${file.content}`).join('\n\n')
}

export async function buildAgentGradingArtifact(
  workDir: string,
  finalResponse: string,
): Promise<string> {
  const workspace = await snapshotWorkDir(workDir)
  return [`## Final response\n\n${finalResponse}`, `## Final workspace\n\n${workspace}`].join(
    '\n\n',
  )
}

export type HiddenVerificationResult = {
  passed: boolean
  output: string
  durationMs: number
  exitCode?: number
}

export type AgentWorkspaceGradingResult = {
  gradingArtifact: string
  graderResults: [string, boolean][]
  score: number
  hiddenVerification?: HiddenVerificationResult
}

const PASSTHROUGH_ENV_NAMES = ['LANG', 'LC_ALL', 'NO_COLOR', 'SSL_CERT_FILE', 'TERM', 'TMPDIR']

// Tags the accountless apps `clerk init` creates during evals so Data can exclude them
// from onboarding metrics and Platform can clean them up. CLI versions that predate
// the variable ignore it.
export const EVAL_ACCOUNTLESS_SOURCE = 'clerk-eval'

export function buildVerificationEnvironment(
  envPath: string,
  workDir: string,
  homeDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    CLERK_EVAL_WORKSPACE: workDir,
    HOME: homeDir,
    NODE_ENV: 'test',
    PATH: envPath,
  }
  for (const name of PASSTHROUGH_ENV_NAMES) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return env
}

export async function runHiddenVerification(
  workDir: string,
  config: ResolvedAgentVerificationConfig,
  envPath: string,
): Promise<HiddenVerificationResult> {
  const startTime = Date.now()
  const testsDir = await createTempWorkDir('hidden-tests')
  const homeDir = await createTempHomeDir('hidden-tests')

  try {
    await fs.cp(config.testsPath, testsDir, { recursive: true, force: true })

    return await new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, ['test', '.'], {
        cwd: testsDir,
        env: buildVerificationEnvironment(envPath, workDir, homeDir),
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let output = ''
      let timedOut = false
      let forceKillId: ReturnType<typeof setTimeout> | undefined

      const appendOutput = (data: Buffer) => {
        if (output.length >= MAX_HIDDEN_VERIFICATION_OUTPUT) return
        output += data.toString().slice(0, MAX_HIDDEN_VERIFICATION_OUTPUT - output.length)
      }

      proc.stdout.on('data', appendOutput)
      proc.stderr.on('data', appendOutput)

      const timeoutId = setTimeout(() => {
        timedOut = true
        proc.kill('SIGTERM')
        forceKillId = setTimeout(() => proc.kill('SIGKILL'), AGENT_KILL_GRACE)
      }, DEFAULT_HIDDEN_VERIFICATION_TIMEOUT)

      proc.on('close', (code) => {
        clearTimeout(timeoutId)
        if (forceKillId) clearTimeout(forceKillId)
        const sanitizedOutput = output
          .replaceAll(testsDir, '<hidden-tests>')
          .replaceAll(workDir, '<workspace>')
        const noTestsRan = /did not match any test files|no tests found|\b0 tests?\b/i.test(output)
        resolve({
          passed: !timedOut && code === 0 && !noTestsRan,
          output: timedOut
            ? `${sanitizedOutput}\nTimed out after ${DEFAULT_HIDDEN_VERIFICATION_TIMEOUT}ms`
            : sanitizedOutput,
          durationMs: Date.now() - startTime,
          exitCode: code ?? -1,
        })
      })

      proc.on('error', (error) => {
        clearTimeout(timeoutId)
        if (forceKillId) clearTimeout(forceKillId)
        reject(error)
      })
    })
  } finally {
    await cleanupTempWorkDir(testsDir)
    await cleanupTempWorkDir(homeDir)
  }
}

/** Spreads a parser's command results into an `AgentExecResult`, omitting an empty failure list. */
export function executedCommandResults(results: {
  commands: string[]
  failedCommandIndexes: number[]
}): Pick<AgentExecResult, 'executedCommands' | 'failedCommandIndexes'> {
  return results.failedCommandIndexes.length
    ? { executedCommands: results.commands, failedCommandIndexes: results.failedCommandIndexes }
    : { executedCommands: results.commands }
}

export async function gradeAgentWorkspace(args: {
  workDir: string
  finalResponse: string
  evalPath: string
  gradersPath?: string
  verification?: ResolvedAgentVerificationConfig
  envPath: string
  executedCommands?: readonly string[]
  failedCommandIndexes?: readonly number[]
}): Promise<AgentWorkspaceGradingResult> {
  const gradingArtifact = await buildAgentGradingArtifact(args.workDir, args.finalResponse)
  const graderModule = args.gradersPath
    ? ((await import(args.gradersPath)) as { graders: Graders })
    : ((await import(path.join(args.evalPath, 'graders.ts'))) as { graders: Graders })

  const graderResults = await runGraders(graderModule.graders, gradingArtifact, {
    executedCommands: args.executedCommands,
    failedCommandIndexes: args.failedCommandIndexes,
  })
  const hiddenVerification = args.verification
    ? await runHiddenVerification(args.workDir, args.verification, args.envPath)
    : undefined

  const hiddenGraderResult: [string, boolean] | undefined = hiddenVerification
    ? ['hidden_functional_tests', hiddenVerification.passed]
    : undefined
  const resultsWithHidden = hiddenGraderResult
    ? [...graderResults, hiddenGraderResult]
    : graderResults
  const score = hiddenVerification?.passed === false ? 0 : computeScore(graderResults)

  return {
    gradingArtifact,
    graderResults: resultsWithHidden,
    score,
    hiddenVerification,
  }
}

export function hasClerkInitProvisioningWarning(output: string): boolean {
  return /Could not (?:set up development keys|reach api\.clerk\.com within 15s)\.?/.test(output)
}

export function buildAgentTranscript(args: {
  agentLabel: string
  prompt: string
  result: AgentExecResult
  graderResults: [string, boolean][]
  gradingArtifact: string
  hiddenVerification?: HiddenVerificationResult
  score?: number
}): string {
  const scorePercent = args.score === undefined ? 'Not graded' : `${(args.score * 100).toFixed(1)}%`
  const commands = args.result.executedCommands ?? []
  const failed = new Set(args.result.failedCommandIndexes ?? [])
  const commandSummary = commands.length
    ? commands
        .map(
          (command, index) =>
            `${index + 1}. ${JSON.stringify(command)}${failed.has(index) ? ' (failed)' : ''}`,
        )
        .join('\n')
    : 'None observed'
  const errorSummary = args.result.error ? `\n- **Error**: ${args.result.error}` : ''
  const hiddenSummary = args.hiddenVerification
    ? `\n\n## Hidden Verification\n**Passed**: ${args.hiddenVerification.passed}\n**Duration**: ${(args.hiddenVerification.durationMs / 1000).toFixed(2)}s\n**Exit Code**: ${args.hiddenVerification.exitCode ?? 'unknown'}`
    : ''

  return `# ${args.agentLabel} Agent Transcript

## Execution Info
- **Duration**: ${(args.result.duration / 1000).toFixed(2)}s
- **Exit Code**: ${args.result.exitCode}
- **Success**: ${args.result.success}${errorSummary}\n\n## Executed Commands\n${commandSummary}\n\n## Prompt
\`\`\`markdown
${args.prompt.trim()}
\`\`\`

## Output
\`\`\`
${args.gradingArtifact.slice(0, 10000)}${args.gradingArtifact.length > 10000 ? '\n... (truncated)' : ''}
\`\`\`
${hiddenSummary}

## Grader Results
**Score: ${scorePercent}**

| Grader | Result |
|--------|--------|
${args.graderResults.map(([name, p]) => `| ${name} | ${p ? 'PASS' : 'FAIL'} |`).join('\n')}
`
}

/**
 * Builds the agent's environment from an allowlist. HOME is always the run's
 * temp home, never the host's, so baseline runs see no host skills.
 */
export function buildAgentEnvironment(
  agentType: AgentType,
  envPath: string,
  homeDir: string,
  gatewayCredential = getGatewayCredential(),
  extraEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return { ...baseAgentEnvironment(agentType, envPath, homeDir, gatewayCredential), ...extraEnv }
}

function baseAgentEnvironment(
  agentType: AgentType,
  envPath: string,
  homeDir: string,
  gatewayCredential: string | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    BUN_INSTALL_CACHE_DIR: path.join(AGENT_PACKAGE_CACHE_DIR, 'bun'),
    CLERK_ACCOUNTLESS_SOURCE:
      process.env.CLERK_ACCOUNTLESS_SOURCE?.trim() || EVAL_ACCOUNTLESS_SOURCE,
    HOME: homeDir,
    PATH: envPath,
    npm_config_cache: path.join(AGENT_PACKAGE_CACHE_DIR, 'npm'),
  }
  for (const name of PASSTHROUGH_ENV_NAMES) {
    if (process.env[name]) env[name] = process.env[name]
  }

  if (gatewayCredential) {
    if (agentType === 'claude-code') {
      env.ANTHROPIC_AUTH_TOKEN = gatewayCredential
      env.ANTHROPIC_BASE_URL = VERCEL_AI_GATEWAY_URL
    } else {
      env[VERCEL_AI_GATEWAY_KEY_ENV] = gatewayCredential
    }
    return env
  }

  if (agentType === 'claude-code') {
    if (process.env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY
    return env
  }

  // Without ~/.codex/auth.json, `codex exec` only authenticates from CODEX_API_KEY.
  const openAIKey = process.env.CODEX_API_KEY ?? process.env.OPENAI_API_KEY
  if (openAIKey) {
    env.CODEX_API_KEY = openAIKey
    env.OPENAI_API_KEY = openAIKey
  }
  return env
}

export function getAgentTransport(): 'vercel-ai-gateway' | 'direct' {
  return getGatewayCredential() ? 'vercel-ai-gateway' : 'direct'
}

export function getCodexGatewayArgs(
  model: string,
  gatewayConfigured = Boolean(getGatewayCredential()),
): string[] {
  if (!gatewayConfigured) return ['--model', model]

  const gatewayModel = model.includes('/') ? model : `openai/${model}`
  return [
    '--model',
    gatewayModel,
    '--config',
    'model_provider="vercel-ai-gateway"',
    '--config',
    'model_providers.vercel-ai-gateway.name="Vercel AI Gateway"',
    '--config',
    `model_providers.vercel-ai-gateway.base_url=${JSON.stringify(VERCEL_AI_GATEWAY_OPENAI_URL)}`,
    '--config',
    `model_providers.vercel-ai-gateway.env_key=${JSON.stringify(VERCEL_AI_GATEWAY_KEY_ENV)}`,
    '--config',
    'model_providers.vercel-ai-gateway.wire_api="responses"',
  ]
}

/**
 * Setup skills for Claude Code auto-discovery.
 * Creates CLAUDE.md with skill content in the working directory.
 * Claude Code automatically loads CLAUDE.md at startup.
 *
 * @param workDir - Temporary working directory for the eval
 * @param skillsSourcePath - Path to the skills repo
 * @param evalPath - Eval path for skill mapping (e.g., 'evals/auth/protect')
 * @returns Array of skill names that were successfully loaded
 */
export async function setupSkills(
  workDir: string,
  skillsSourcePath: string,
  evalPath: string,
): Promise<string[]> {
  return createSkillsClaudeMd(evalPath, skillsSourcePath, workDir)
}

/**
 * Agent-specific context file names.
 * Each agent loads its own context file at startup.
 */
export const AGENT_CONTEXT_FILES: Record<string, string> = {
  'claude-code': 'CLAUDE.md',
  codex: 'AGENTS.md',
  gemini: 'GEMINI.md',
  cursor: '.cursorrules',
}

/**
 * Write agent-specific context files into the work directory.
 * If skills were loaded into CLAUDE.md, also copies the content
 * to the appropriate context file for the target agent.
 */
export async function setupAgentContext(workDir: string, agentType: string): Promise<void> {
  const contextFile = AGENT_CONTEXT_FILES[agentType]
  if (!contextFile || contextFile === 'CLAUDE.md') return

  // If CLAUDE.md exists (from setupSkills), copy content to agent-specific file
  const claudeMdPath = path.join(workDir, 'CLAUDE.md')
  try {
    const content = await fs.readFile(claudeMdPath, 'utf8')
    await fs.writeFile(path.join(workDir, contextFile), content)
  } catch {
    // No CLAUDE.md exists, nothing to copy
  }
}
