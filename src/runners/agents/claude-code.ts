/**
 * Claude Code Agent Runner
 *
 * Spawns the Claude Code CLI to execute evaluations.
 * Supports MCP integration via temporary .mcp.json config.
 *
 * Uses --output-format stream-json to capture the final assistant message.
 * Graders also receive a snapshot of the final workspace.
 *
 * With MCP:
 *   Creates .mcp.json in working directory, then runs claude.
 */
import { spawn } from 'node:child_process'
import type { RunnerResult } from '@/src/interfaces'
import type { AgentExecResult, AgentRunnerArgs } from '@/src/interfaces/agent'
import { OK } from '@/src/utils/result'
import {
  AGENT_KILL_GRACE,
  buildAgentEnvironment,
  buildAgentPrompt,
  buildAgentTranscript,
  hasClerkInitProvisioningWarning,
  cleanupTempMCPConfig,
  cleanupTempWorkDir,
  copyWorkspace,
  createTempMCPConfig,
  createTempHomeDir,
  createTempWorkDir,
  executedCommandResults,
  DEFAULT_AGENT_TIMEOUT,
  gradeAgentWorkspace,
  setupSkills,
} from './shared'

type StreamJsonMessage = {
  type: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }
  message?: {
    role: string
    content: Array<{
      type: string
      text?: string
      name?: string
      id?: string
      tool_use_id?: string
      is_error?: boolean
      input?: Record<string, unknown>
      content?: string | Array<{ text?: string }>
    }>
  }
}

export function parseClaudeUsage(raw: string): AgentExecResult['tokens'] {
  for (const line of raw.split('\n').reverse()) {
    try {
      const event = JSON.parse(line) as StreamJsonMessage
      if (event.type !== 'result' || !event.usage) continue
      const promptTokens =
        (event.usage.input_tokens ?? 0) +
        (event.usage.cache_creation_input_tokens ?? 0) +
        (event.usage.cache_read_input_tokens ?? 0)
      const completionTokens = event.usage.output_tokens ?? 0
      return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
    } catch {
      // Ignore non-JSON diagnostics.
    }
  }
  return undefined
}

/**
 * Parse stream-json NDJSON output and return the final assistant text block.
 */
export function parseStreamJson(raw: string): string {
  const assistantMessages: string[] = []

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let msg: StreamJsonMessage
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }

    if (msg.type === 'assistant' && msg.message?.content) {
      const text = msg.message.content
        .filter((block) => block.type === 'text' && block.text)
        .map((block) => block.text)
        .join('\n\n')
      if (text) assistantMessages.push(text)
    }
  }

  return assistantMessages.at(-1) ?? ''
}

export function parseClaudeProvisioningWarning(raw: string): boolean {
  const pending = new Map<string, string>()
  for (const line of raw.split('\n')) {
    try {
      const event = JSON.parse(line) as StreamJsonMessage
      for (const block of event.message?.content ?? []) {
        if (
          event.type === 'assistant' &&
          block.type === 'tool_use' &&
          block.name === 'Bash' &&
          block.id &&
          typeof block.input?.command === 'string'
        )
          pending.set(block.id, block.input.command)
        if (event.type !== 'user' || block.type !== 'tool_result' || !block.tool_use_id) continue
        const command = pending.get(block.tool_use_id)
        pending.delete(block.tool_use_id)
        if (!command || !/\bclerk@latest\s+init\b/.test(command)) continue
        const output =
          typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((item) => item.text ?? '').join('\n')
              : ''
        if (hasClerkInitProvisioningWarning(output)) return true
      }
    } catch {
      // Ignore non-JSON diagnostics.
    }
  }
  return false
}

export function parseClaudeCommands(raw: string): string[] {
  return parseClaudeCommandResults(raw).commands
}

/** Bash commands with a tool result, in order, and the indexes of those that returned an error. */
export function parseClaudeCommandResults(raw: string): {
  commands: string[]
  failedCommandIndexes: number[]
} {
  const commands: string[] = []
  const failedCommandIndexes: number[] = []
  const pending = new Map<string, string>()
  for (const line of raw.split('\n')) {
    try {
      const event = JSON.parse(line) as StreamJsonMessage
      for (const block of event.message?.content ?? []) {
        if (
          event.type === 'assistant' &&
          block.type === 'tool_use' &&
          block.name === 'Bash' &&
          block.id &&
          typeof block.input?.command === 'string'
        ) {
          pending.set(block.id, block.input.command)
        }
        if (event.type === 'user' && block.type === 'tool_result' && block.tool_use_id) {
          const command = pending.get(block.tool_use_id)
          if (command) {
            if (block.is_error) failedCommandIndexes.push(commands.length)
            commands.push(command)
          }
          pending.delete(block.tool_use_id)
        }
      }
    } catch {
      // Ignore non-JSON diagnostics.
    }
  }
  return { commands, failedCommandIndexes }
}

/**
 * Execute Claude Code CLI and capture the full conversation via stream-json.
 */
async function execClaude(
  prompt: string,
  workDir: string,
  homeDir: string,
  timeout: number,
  executablePath: string,
  envPath: string,
  model: string,
  mcpConfigPath?: string,
  extraEnv?: Record<string, string>,
  disallowedTools: string[] = [],
  claudeSettings?: Record<string, unknown>,
  userConfig = false,
): Promise<AgentExecResult> {
  const startTime = Date.now()

  return new Promise((resolve) => {
    const args = [
      '--print',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--setting-sources',
      userConfig ? 'user,project' : 'project',
      // A prepared home's user MCP servers and plugin MCP servers load only without this.
      ...(userConfig && !mcpConfigPath ? [] : ['--strict-mcp-config']),
      '--dangerously-skip-permissions',
      // Pin the agent model explicitly — the CLI flag wins over user settings
      // and session context, which otherwise select a model the eval API key
      // may not serve (instant 404, graded as a zero-score husk). Resolved in
      // the main process: Tinypool workers run with a trimmed environment.
      '--model',
      model,
      ...(mcpConfigPath ? ['--mcp-config', mcpConfigPath] : []),
      ...(claudeSettings ? ['--settings', JSON.stringify(claudeSettings)] : []),
      ...(disallowedTools.length ? ['--disallowedTools', ...disallowedTools, '--'] : []),
      prompt,
    ]

    const proc = spawn(executablePath, args, {
      cwd: workDir,
      env: buildAgentEnvironment('claude-code', envPath, homeDir, undefined, extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let timedOut = false
    let forceKillId: ReturnType<typeof setTimeout> | undefined

    proc.stdout.on('data', (data: Buffer) => {
      stdout += data.toString()
    })

    // stderr is ignored for grading — only used for CLI diagnostics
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
      const fullOutput = parseStreamJson(stdout)

      resolve({
        success: !timedOut && code === 0,
        output: fullOutput,
        ...executedCommandResults(parseClaudeCommandResults(stdout)),
        provisioningWarning: parseClaudeProvisioningWarning(stdout),
        duration,
        timedOut,
        exitCode: timedOut ? -1 : (code ?? -1),
        tokens: parseClaudeUsage(stdout),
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
      const fullOutput = parseStreamJson(stdout)
      resolve({
        success: false,
        output: fullOutput,
        ...executedCommandResults(parseClaudeCommandResults(stdout)),
        provisioningWarning: parseClaudeProvisioningWarning(stdout),
        duration: Date.now() - startTime,
        timedOut,
        error: err.message,
        exitCode: -1,
        tokens: parseClaudeUsage(stdout),
      })
    })
  })
}

/**
 * Claude Code agent runner.
 *
 * 1. Load prompt from PROMPT.md
 * 2. Create .mcp.json if MCP enabled
 * 3. Spawn claude CLI with --print --dangerously-skip-permissions
 * 4. Wait for completion (with timeout)
 * 5. Load graders and run against output
 * 6. Return { score, debug? }
 */
export default async function exec({
  evalPath,
  promptOverride,
  debug = false,
  captureTranscript = false,
  mcpConfig,
  skillsConfig,
  timeout = DEFAULT_AGENT_TIMEOUT,
  executablePath,
  envPath,
  model,
  workspacePath,
  gradersPath,
  verification,
  onWorkspaceReady,
  preserveWorkspace = false,
  extraEnv,
  disallowedTools,
  claudeSettings,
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
  let mcpConfigPath: string | undefined

  try {
    // 1. Build prompt
    const prompt = await buildAgentPrompt(evalPath, promptOverride)

    // 2. Create temp work directory
    const evalName = evalPath.split('/').slice(-2).join('-')
    workDir = await createTempWorkDir(evalName)
    homeDir = await createTempHomeDir(evalName)
    await prepareHome?.(homeDir)

    // 2b. Copy fixtures into work dir (before MCP/skills setup)
    if (workspacePath) {
      await copyWorkspace(workDir, workspacePath)
    }

    // 3. Create MCP config if enabled
    if (mcpConfig?.enabled) {
      mcpConfigPath = await createTempMCPConfig(workDir, mcpConfig)
    }

    // 3b. Setup skills if enabled
    if (skillsConfig?.enabled) {
      const linkedSkills = await setupSkills(
        workDir,
        skillsConfig.sourcePath,
        skillsConfig.evalPath,
      )
      if (skillsConfig.evalPath === 'evals/add-auth' && !linkedSkills.includes('clerk-setup')) {
        throw new Error('Skills run did not install clerk-setup from the evaluated checkout')
      }
      if (debug && linkedSkills.length > 0) {
        console.log(
          `[skills] Loaded skills for ${skillsConfig.evalPath}: ${linkedSkills.join(', ')}`,
        )
        // Debug: verify CLAUDE.md was created
        const fs = await import('node:fs/promises')
        const claudeMdPath = `${workDir}/CLAUDE.md`
        try {
          const content = await fs.readFile(claudeMdPath, 'utf8')
          console.log(`[skills] CLAUDE.md created at: ${claudeMdPath}`)
          console.log(`[skills] CLAUDE.md size: ${content.length} chars`)
          console.log(`[skills] CLAUDE.md preview: ${content.slice(0, 200)}...`)
        } catch {
          console.log(`[skills] ERROR: CLAUDE.md not found at ${claudeMdPath}`)
        }
      }
    }

    // 4. Execute Claude Code CLI
    if (debug) {
      console.log(`[debug] Executing Claude Code in workDir: ${workDir}`)
    }
    const result = await execClaude(
      prompt,
      workDir,
      homeDir,
      timeout,
      executablePath,
      envPath,
      model,
      mcpConfigPath,
      extraEnv,
      disallowedTools,
      claudeSettings,
      Boolean(prepareHome),
    )

    await onWorkspaceReady?.(workDir, result)

    if (!result.success) {
      return { ok: false as const, error: result.error || 'Claude Code execution failed' }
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
                agentLabel: 'Claude Code',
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
    // Return error as string for cross-process serialization
    const errorMessage = error instanceof Error ? error.message : String(error)
    return { ok: false as const, error: errorMessage }
  } finally {
    // Cleanup — skip work dir cleanup in debug mode so it can be inspected
    if (mcpConfigPath) {
      await cleanupTempMCPConfig(mcpConfigPath)
    }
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
