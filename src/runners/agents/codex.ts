/**
 * Codex Agent Runner
 *
 * Spawns the Codex CLI (codex exec) to execute evaluations.
 * Uses --json flag to capture JSONL events including tool calls and file writes.
 *
 * Key differences from Claude Code:
 * - Uses `codex exec` subcommand (non-interactive)
 * - Workspace-write sandbox permissions
 * - JSONL event stream via --json flag
 * - Context file: AGENTS.md (via setupAgentContext)
 */
import { execSync, spawn } from 'node:child_process'
import type { RunnerResult } from '@/src/interfaces'
import type { AgentExecResult, AgentRunnerArgs } from '@/src/interfaces/agent'
import { OK } from '@/src/utils/result'
import {
  AGENT_KILL_GRACE,
  buildAgentEnvironment,
  buildAgentPrompt,
  buildAgentTranscript,
  hasClerkInitProvisioningWarning,
  cleanupTempWorkDir,
  copyWorkspace,
  createTempHomeDir,
  createTempWorkDir,
  executedCommandResults,
  DEFAULT_AGENT_TIMEOUT,
  gradeAgentWorkspace,
  getCodexGatewayArgs,
  setupAgentContext,
  setupSkills,
} from './shared'

/**
 * Codex JSONL event format (from `codex exec --json`).
 *
 * Real format observed:
 *   {"type":"item.completed","item":{"type":"agent_message","text":"..."}}
 *   {"type":"item.completed","item":{"type":"command_execution","command":"...","aggregated_output":"...","exit_code":0}}
 *   {"type":"item.completed","item":{"type":"file_edit","file_path":"...","content":"..."}}
 *   {"type":"turn.completed","usage":{"input_tokens":...,"output_tokens":...}}
 */
type CodexJsonEvent = {
  type: string
  item?: {
    type: string
    text?: string
    command?: string
    aggregated_output?: string
    exit_code?: number | null
    file_path?: string
    content?: string
    new_content?: string
  }
  usage?: {
    input_tokens: number
    output_tokens: number
  }
}

export function parseCodexUsage(raw: string): AgentExecResult['tokens'] {
  for (const line of raw.split('\n').reverse()) {
    try {
      const event = JSON.parse(line) as CodexJsonEvent
      if (event.type !== 'turn.completed' || !event.usage) continue
      const promptTokens = event.usage.input_tokens
      const completionTokens = event.usage.output_tokens
      return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
    } catch {
      // Ignore non-JSON diagnostics.
    }
  }
  return undefined
}

/**
 * Parse Codex JSONL output and return the final agent message.
 */
export function parseCodexJsonl(raw: string): string {
  const assistantMessages: string[] = []

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let event: CodexJsonEvent
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }

    const item = event.item
    if (!item) continue

    // Agent text messages
    if (item.type === 'agent_message' && item.text) {
      assistantMessages.push(item.text)
    }
  }

  return assistantMessages.at(-1) ?? ''
}

export function parseCodexProvisioningWarning(raw: string): boolean {
  for (const line of raw.split('\n')) {
    try {
      const event = JSON.parse(line) as CodexJsonEvent
      if (
        event.type === 'item.completed' &&
        event.item?.type === 'command_execution' &&
        /\bclerk@latest\s+init\b/.test(event.item.command ?? '') &&
        hasClerkInitProvisioningWarning(event.item.aggregated_output ?? '')
      )
        return true
    } catch {
      // Ignore non-JSON diagnostics.
    }
  }
  return false
}

export function parseCodexCommands(raw: string): string[] {
  return parseCodexCommandResults(raw).commands
}

/** Completed commands, in order, and the indexes of those that exited nonzero. */
export function parseCodexCommandResults(raw: string): {
  commands: string[]
  failedCommandIndexes: number[]
} {
  const commands: string[] = []
  const failedCommandIndexes: number[] = []
  for (const line of raw.split('\n')) {
    try {
      const event = JSON.parse(line) as CodexJsonEvent
      if (
        event.type === 'item.completed' &&
        event.item?.type === 'command_execution' &&
        event.item.command
      ) {
        if (typeof event.item.exit_code === 'number' && event.item.exit_code !== 0) {
          failedCommandIndexes.push(commands.length)
        }
        commands.push(event.item.command)
      }
    } catch {
      // Ignore non-JSON diagnostics.
    }
  }
  return { commands, failedCommandIndexes }
}

/**
 * Execute Codex CLI and capture output via JSONL events.
 */
async function execCodex(
  prompt: string,
  workDir: string,
  homeDir: string,
  timeout: number,
  executablePath: string,
  envPath: string,
  model: string,
  allowNetwork: boolean,
  mcpServerUrl?: string,
  extraEnv?: Record<string, string>,
  userConfig = false,
): Promise<AgentExecResult> {
  const startTime = Date.now()

  return new Promise((resolve) => {
    const args = [
      'exec',
      '--json',
      '--ephemeral',
      '--sandbox',
      'workspace-write',
      // A prepared home's config.toml (an installed plugin, an MCP server) loads only without this.
      ...(userConfig ? [] : ['--ignore-user-config']),
      ...(allowNetwork ? ['--config', 'sandbox_workspace_write.network_access=true'] : []),
      '--ignore-rules',
      ...getCodexGatewayArgs(model),
      ...(mcpServerUrl
        ? ['--config', `mcp_servers.clerk.url=${JSON.stringify(mcpServerUrl)}`]
        : []),
      prompt,
    ]

    const proc = spawn(executablePath, args, {
      cwd: workDir,
      env: buildAgentEnvironment('codex', envPath, homeDir, undefined, extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let timedOut = false
    let forceKillId: ReturnType<typeof setTimeout> | undefined

    proc.stdout.on('data', (data: Buffer) => {
      stdout += data.toString()
    })

    // stderr is ignored for grading
    proc.stderr.on('data', () => {})

    const timeoutId = setTimeout(() => {
      timedOut = true
      proc.kill('SIGTERM')
      forceKillId = setTimeout(() => proc.kill('SIGKILL'), AGENT_KILL_GRACE)
    }, timeout)

    proc.on('close', (code) => {
      clearTimeout(timeoutId)
      if (forceKillId) clearTimeout(forceKillId)
      const duration = Date.now() - startTime
      const fullOutput = parseCodexJsonl(stdout)

      resolve({
        success: !timedOut && code === 0,
        output: fullOutput,
        ...executedCommandResults(parseCodexCommandResults(stdout)),
        provisioningWarning: parseCodexProvisioningWarning(stdout),
        duration,
        timedOut,
        exitCode: timedOut ? -1 : (code ?? -1),
        tokens: parseCodexUsage(stdout),
        error: timedOut
          ? `Timeout after ${timeout}ms`
          : code !== 0
            ? `Exit code: ${code}`
            : undefined,
      })
    })

    proc.on('error', (err) => {
      clearTimeout(timeoutId)
      if (forceKillId) clearTimeout(forceKillId)
      const fullOutput = parseCodexJsonl(stdout)
      resolve({
        success: false,
        output: fullOutput,
        ...executedCommandResults(parseCodexCommandResults(stdout)),
        provisioningWarning: parseCodexProvisioningWarning(stdout),
        duration: Date.now() - startTime,
        timedOut,
        error: err.message,
        exitCode: -1,
        tokens: parseCodexUsage(stdout),
      })
    })
  })
}

/**
 * Codex agent runner.
 *
 * 1. Load prompt from PROMPT.md
 * 2. Create temp work dir + copy fixtures
 * 3. Setup skills (AGENTS.md for Codex)
 * 4. Spawn codex exec with --json
 * 5. Wait for completion (with timeout)
 * 6. Run graders against output
 * 7. Return { score, debug? }
 */
export default async function exec({
  evalPath,
  promptOverride,
  debug = false,
  captureTranscript = false,
  skillsConfig,
  mcpConfig,
  timeout = DEFAULT_AGENT_TIMEOUT,
  executablePath,
  envPath,
  model,
  workspacePath,
  gradersPath,
  verification,
  onWorkspaceReady,
  preserveWorkspace = false,
  allowNetwork = false,
  extraEnv,
  prepareHome,
}: AgentRunnerArgs): Promise<RunnerResult> {
  if (!executablePath) {
    return { ok: false as const, error: 'executablePath is required but was not provided' }
  }
  if (!envPath) {
    return { ok: false as const, error: 'envPath is required but was not provided' }
  }

  let workDir: string | undefined
  let homeDir: string | undefined

  try {
    // 1. Build prompt
    const prompt = await buildAgentPrompt(evalPath, promptOverride)

    // 2. Create temp work directory
    const evalName = evalPath.split('/').slice(-2).join('-')
    workDir = await createTempWorkDir(evalName)
    homeDir = await createTempHomeDir(evalName)
    await prepareHome?.(homeDir)

    // 2b. Copy fixtures into work dir
    if (workspacePath) {
      await copyWorkspace(workDir, workspacePath)
    }

    // 2c. Codex requires a git repo to run. Use the agent's env so host git
    // config (templates, hooks, default branch) can't shape the workspace.
    execSync('git init -q', {
      cwd: workDir,
      env: buildAgentEnvironment('codex', envPath, homeDir),
      stdio: 'ignore',
    })

    // 3. Setup skills if enabled + agent-specific context file
    if (skillsConfig?.enabled) {
      const linkedSkills = await setupSkills(
        workDir,
        skillsConfig.sourcePath,
        skillsConfig.evalPath,
      )
      if (skillsConfig.evalPath === 'evals/add-auth' && !linkedSkills.includes('clerk-setup')) {
        throw new Error('Skills run did not install clerk-setup from the evaluated checkout')
      }
      // Copy CLAUDE.md content to AGENTS.md for Codex
      await setupAgentContext(workDir, 'codex')

      if (debug && linkedSkills.length > 0) {
        console.log(
          `[skills] Loaded skills for ${skillsConfig.evalPath}: ${linkedSkills.join(', ')}`,
        )
      }
    }

    // 4. Execute Codex CLI
    if (debug) {
      console.log(`[debug] Executing Codex in workDir: ${workDir}`)
    }
    const result = await execCodex(
      prompt,
      workDir,
      homeDir,
      timeout,
      executablePath,
      envPath,
      model,
      allowNetwork,
      mcpConfig?.enabled ? mcpConfig.serverUrl : undefined,
      extraEnv,
      Boolean(prepareHome),
    )

    await onWorkspaceReady?.(workDir, result)

    if (!result.success) {
      return { ok: false as const, error: result.error || 'Codex execution failed' }
    }

    const grading = await gradeAgentWorkspace({
      workDir,
      finalResponse: result.output,
      executedCommands: result.executedCommands,
      failedCommandIndexes: result.failedCommandIndexes,
      evalPath,
      gradersPath,
      verification,
      envPath,
    })

    // 6. Return result
    return OK({
      score: grading.score,
      graderResults: grading.graderResults,
      durationMs: result.duration + (grading.hiddenVerification?.durationMs ?? 0),
      tokens: result.tokens,
      debug:
        debug || captureTranscript
          ? {
              prompt,
              response: grading.gradingArtifact,
              graders: grading.graderResults,
              transcript: buildAgentTranscript({
                agentLabel: 'Codex',
                prompt,
                result,
                graderResults: grading.graderResults,
                gradingArtifact: grading.gradingArtifact,
                hiddenVerification: grading.hiddenVerification,
                score: grading.score,
              }),
              hiddenVerification: grading.hiddenVerification
                ? {
                    passed: grading.hiddenVerification.passed,
                    durationMs: grading.hiddenVerification.durationMs,
                    exitCode: grading.hiddenVerification.exitCode,
                  }
                : undefined,
            }
          : undefined,
    })
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    return { ok: false as const, error: errorMessage }
  } finally {
    // Cleanup — skip in debug mode for inspection
    if (workDir && !debug && !preserveWorkspace) await cleanupTempWorkDir(workDir)
    if (homeDir && !debug) await cleanupTempWorkDir(homeDir)
    if (workDir && (debug || preserveWorkspace)) {
      console.log(`[workspace] Preserved: ${workDir}`)
    }
    if (homeDir && debug) {
      console.log(`[debug] Home dir preserved: ${homeDir}`)
    }
  }
}
