import { describe, expect, test } from 'bun:test'
import {
  parseClaudeCommandResults,
  parseClaudeCommands,
  parseClaudeProvisioningWarning,
  parseClaudeUsage,
  parseStreamJson,
} from './claude-code'
import {
  parseCodexCommandResults,
  parseCodexCommands,
  parseCodexJsonl,
  parseCodexProvisioningWarning,
  parseCodexUsage,
} from './codex'

describe('agent event parsers', () => {
  test('records token usage from terminal agent events', () => {
    expect(
      parseClaudeUsage(
        JSON.stringify({
          type: 'result',
          usage: { input_tokens: 120, output_tokens: 30 },
        }),
      ),
    ).toEqual({ promptTokens: 120, completionTokens: 30, totalTokens: 150 })
    expect(
      parseCodexUsage(
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 200, output_tokens: 40 },
        }),
      ),
    ).toEqual({ promptTokens: 200, completionTokens: 40, totalTokens: 240 })
  })

  test('Claude grading uses only the final assistant message', () => {
    const output = [
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'intermediate answer' }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', content: 'secret tool output' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'final part one' },
            { type: 'text', text: 'final part two' },
          ],
        },
      }),
    ].join('\n')

    expect(parseStreamJson(output)).toBe('final part one\n\nfinal part two')
  })

  test('Codex grading uses only the final agent message', () => {
    const output = [
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'draft' } }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', aggregated_output: 'secret command output' },
      }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'final' } }),
    ].join('\n')

    expect(parseCodexJsonl(output)).toBe('final')
  })

  test('only completed Codex command events count as execution', () => {
    const output = [
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'Run npx -y clerk@latest init' },
      }),
      JSON.stringify({
        type: 'item.started',
        item: { type: 'command_execution', command: 'npx -y clerk@latest init' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', command: 'npx -y clerk@latest init', exit_code: 0 },
      }),
    ].join('\n')
    expect(parseCodexCommands(output)).toEqual(['npx -y clerk@latest init'])
  })

  test('records which Codex commands exited nonzero', () => {
    const output = [
      { command: 'npx -y plugins add clerk/skills --yes', exit_code: 1 },
      { command: 'npx -y clerk@latest init', exit_code: 0 },
    ]
      .map((item) =>
        JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', ...item } }),
      )
      .join('\n')
    expect(parseCodexCommandResults(output)).toEqual({
      commands: ['npx -y plugins add clerk/skills --yes', 'npx -y clerk@latest init'],
      failedCommandIndexes: [0],
    })
  })

  test('records which Claude Bash commands returned an error', () => {
    const call = (id: string, command: string) =>
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
      })
    const result = (id: string, isError: boolean) =>
      JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: id, content: 'out', is_error: isError }],
        },
      })
    const output = [
      call('a', 'npx -y plugins add clerk/skills --yes'),
      result('a', true),
      call('b', 'npx -y clerk@latest init'),
      result('b', false),
    ].join('\n')
    expect(parseClaudeCommandResults(output)).toEqual({
      commands: ['npx -y plugins add clerk/skills --yes', 'npx -y clerk@latest init'],
      failedCommandIndexes: [0],
    })
  })

  test('only Claude Bash tool calls count as execution', () => {
    const output = [
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Run npx -y clerk@latest init' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool-1',
              name: 'Bash',
              input: { command: 'npx -y clerk@latest init' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'done' }] },
      }),
    ].join('\n')
    expect(parseClaudeCommands(output)).toEqual(['npx -y clerk@latest init'])
  })

  test('recognizes provisioning warnings only in completed Clerk init output', () => {
    const claude = [
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Could not set up development keys.' },
            {
              type: 'tool_use',
              id: 'init',
              name: 'Bash',
              input: { command: 'npx -y clerk@latest init --framework next' },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'init',
              content: [{ text: 'Could not reach api.clerk.com within 15s.' }],
            },
          ],
        },
      }),
    ].join('\n')
    const codex = JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'command_execution',
        command: 'npx -y clerk@latest init',
        aggregated_output: 'Could not set up development keys.',
        exit_code: 0,
      },
    })
    expect(parseClaudeProvisioningWarning(claude)).toBe(true)
    expect(parseCodexProvisioningWarning(codex)).toBe(true)
    expect(
      parseClaudeProvisioningWarning(
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Could not set up development keys.' }] },
        }),
      ),
    ).toBe(false)
    expect(
      parseCodexProvisioningWarning(codex.replace('clerk@latest init', 'clerk@latest deploy')),
    ).toBe(false)
  })

  test('an unreturned Claude tool request does not count as executed', () => {
    const output = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'pending',
            name: 'Bash',
            input: { command: 'npx -y clerk@latest init' },
          },
        ],
      },
    })
    expect(parseClaudeCommands(output)).toEqual([])
  })
})
