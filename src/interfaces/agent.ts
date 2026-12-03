/**
 * Agent-specific types for CLI-based evaluation runners.
 *
 * Unlike API-based runners that use AI SDK's generateText,
 * agent runners spawn CLI tools and capture their final result.
 */

/**
 * Supported agent types with implemented runners.
 */
export type AgentType = 'claude-code' | 'codex'

/**
 * MCP configuration for agent runners.
 * When enabled, creates a temporary .mcp.json config file.
 */
export type AgentMCPConfig = {
  enabled: boolean
  serverUrl: string
}

/**
 * Skills configuration for agent runners.
 * When enabled, creates CLAUDE.md with relevant skill content for auto-discovery.
 */
export type AgentSkillsConfig = {
  enabled: boolean
  /** Path to the skills repo (e.g., /path/to/skills/skills) */
  sourcePath: string
  /** Eval path for skill mapping (e.g., 'evals/auth/protect') */
  evalPath: string
}

export type AgentVerificationConfig = {
  testsPath: string
}

export type AgentEvaluationConfig = {
  workspacePath: string
  verification?: AgentVerificationConfig
}

export type ResolvedAgentVerificationConfig = {
  testsPath: string
}

export type ResolvedAgentEvaluationConfig = {
  workspacePath: string
  verification?: ResolvedAgentVerificationConfig
}

/**
 * Arguments passed to agent runners.
 */
export type AgentRunnerArgs = {
  /** The agent type to use */
  agent: AgentType
  /** Path to the evaluation directory */
  evalPath: string
  /** Exact prompt supplied by a controlled experiment instead of the eval's default source. */
  promptOverride?: string
  /** Enable debug output */
  debug?: boolean
  /** Return a transcript without preserving the workspace or logging debug output. */
  captureTranscript?: boolean
  /** MCP configuration (optional) */
  mcpConfig?: AgentMCPConfig
  /** Skills configuration (optional) */
  skillsConfig?: AgentSkillsConfig
  /** Timeout in milliseconds (default: 600000 = 10 min) */
  timeout?: number
  /** Full path to the CLI executable (resolved in main process) */
  executablePath?: string
  /** PATH environment variable from main process */
  envPath?: string
  model: string
  workspacePath?: string
  /** Full path to the variant grader file (e.g., .../graders/nextjs.ts) */
  gradersPath?: string
  verification?: ResolvedAgentVerificationConfig
  /** Inspect and export experiment evidence before the disposable workspace is deleted. */
  onWorkspaceReady?: (workDir: string, execution: AgentExecResult) => Promise<void>
  /** Keep the workspace for manual browser checks. */
  preserveWorkspace?: boolean
  /** Allow network access inside Codex's workspace-write sandbox for accountless setup trials. */
  allowNetwork?: boolean
  /** Extra variables for the agent's environment, such as forcing npm offline in a fake world. */
  extraEnv?: Record<string, string>
  /** Claude Code tools to disable, such as its web tools in a fake world. */
  disallowedTools?: string[]
  /** Claude Code settings passed with `--settings`, such as its bash sandbox in a fake world. */
  claudeSettings?: Record<string, unknown>
  /**
   * Writes agent config into the run's temp HOME before the agent starts, such as an installed
   * plugin or a user MCP server in a fake world. When set, the agent reads that user config:
   * Claude Code adds `user` to `--setting-sources` and drops `--strict-mcp-config` (unless
   * `mcpConfig` is on), and Codex drops `--ignore-user-config`.
   */
  prepareHome?: (homeDir: string) => Promise<void>
}

/**
 * Raw result from agent execution (before grading).
 */
export type AgentExecResult = {
  /** Whether the CLI command succeeded */
  success: boolean
  /** Combined stdout/stderr output */
  output: string
  /** Commands observed in the agent's structured tool events, never inferred from prose. */
  executedCommands?: string[]
  /** Indexes into `executedCommands` of commands that returned an error or exited nonzero. */
  failedCommandIndexes?: number[]
  /** Clerk init emitted a known development-key provisioning warning. */
  provisioningWarning?: boolean
  /** The agent CLI exceeded its execution deadline. */
  timedOut?: boolean
  /** Execution duration in milliseconds */
  duration: number
  /** Error message if failed */
  error?: string
  /** Exit code from the CLI */
  exitCode?: number
  tokens?: { promptTokens: number; completionTokens: number; totalTokens: number }
}

/**
 * Information about an agent for display purposes.
 */
export type AgentInfo = {
  /** Agent type identifier */
  type: AgentType
  /** Human-readable label */
  label: string
  /** CLI command used */
  command: string
}

/**
 * Available agents configuration.
 */
export const AGENTS: Record<AgentType, AgentInfo> = {
  'claude-code': {
    type: 'claude-code',
    label: 'Claude Code',
    command: 'claude',
  },
  codex: {
    type: 'codex',
    label: 'Codex',
    command: 'codex',
  },
}

/**
 * Get agent info by type.
 */
export function getAgentInfo(type: AgentType): AgentInfo {
  return AGENTS[type]
}

/**
 * Get all available agent types.
 */
export function getAllAgentTypes(): AgentType[] {
  return Object.keys(AGENTS) as AgentType[]
}
