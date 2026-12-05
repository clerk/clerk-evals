import { afterEach, describe, expect, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  installsApprovedSkills,
  skipsDeclinedSkills,
} from '@/src/evals/add-auth/graders/init-command'
import { CRITICAL, criticalFor, grade } from './grade'
import { CLAUDE_PLUGIN_ID, CODEX_PLUGIN_ID, parseStartStates } from './start-state'
import { foreignClerkKeys, projectState } from './trial'
import {
  createWorld,
  readCalls,
  readStubRequests,
  realClerkCli,
  safeHostPath,
  STUB_KEYS,
  type Call,
  type World,
} from './world'

const FIXTURE = path.resolve(import.meta.dir, '../../experiments/nextjs-prompt-ab/fixtures/next16')
/** Tests that run the real Clerk CLI skip on machines without one, but never in CI. */
const hasCli = (() => {
  try {
    return Boolean(realClerkCli())
  } catch (error) {
    if (process.env.CI) throw error
    return false
  }
})()
const worlds: World[] = []
afterEach(() => {
  for (const world of worlds.splice(0)) world.close()
})

async function sandbox(withHomeAgents: string[] = ['.claude']) {
  const world = await createWorld({ cliVersion: '4.4.0' })
  worlds.push(world)
  const home = mkdtempSync(path.join(tmpdir(), 'fake-home-'))
  for (const dir of withHomeAgents) mkdirSync(path.join(home, dir), { recursive: true })
  const run = (cwd: string, line: string) =>
    spawnSync('/bin/sh', ['-c', line], {
      cwd,
      encoding: 'utf8',
      env: { PATH: world.path, HOME: home, ...world.env },
      timeout: 60_000,
    })
  return { world, home, run }
}

function app(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fake-app-'))
  cpSync(FIXTURE, dir, { recursive: true })
  return dir
}

describe.skipIf(!hasCli)('fake world', () => {
  test('never puts a real Clerk binary on PATH, and points the CLI at the stub', async () => {
    const { world } = await sandbox()
    expect(world.path.split(path.delimiter)[0]).toBe(world.bin)
    for (const dir of safeHostPath()) expect(existsSync(path.join(dir, 'clerk'))).toBe(false)
    expect(world.env.npm_config_offline).toBe('true')
    expect(world.env.CLERK_BACKEND_API_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(world.env.HTTPS_PROXY).toBe(world.env.CLERK_BACKEND_API_URL)
  })

  test('the real init writes the stub keys and runs its installs through the fakes', async () => {
    const { world, run } = await sandbox()
    const dir = app()
    const withSkills = run(dir, 'npx -y clerk@latest init -y')
    expect(withSkills.status).toBe(0)
    expect(readFileSync(path.join(dir, '.env.local'), 'utf8')).toContain(STUB_KEYS.publishable_key)
    expect(existsSync(path.join(dir, 'proxy.ts'))).toBe(true)
    expect(foreignClerkKeys(dir)).toEqual([])
    const afterFirst = readCalls(world.log).length
    expect(run(dir, 'npx -y clerk@latest init -y --no-skills').status).toBe(0)
    const calls = readCalls(world.log)
    const skillsAdds = (list: Call[]) =>
      list.filter((c) => c.tool === 'skills' && c.command === 'add' && c.parent === 'clerk')
    expect(skillsAdds(calls.slice(0, afterFirst))).toHaveLength(1)
    expect(skillsAdds(calls.slice(afterFirst))).toHaveLength(0)
    expect(calls.filter((c) => c.tool === 'clerk').map((c) => [c.command, c.exit])).toEqual([
      ['init', 0],
      ['init', 0],
    ])
    expect(
      readStubRequests(world.stubLog).filter(
        (r) => r.kind === 'api' && r.url.startsWith('/v1/accountless_applications'),
      ).length,
    ).toBeGreaterThan(0)
    expect(readStubRequests(world.stubLog).filter((r) => r.kind === 'proxy')).toEqual([])
  })

  test('the real CLI rejects --framework nextjs and scaffolds an empty folder for next', async () => {
    const { world, run } = await sandbox()
    const empty = mkdtempSync(path.join(tmpdir(), 'fake-empty-'))
    expect(run(empty, 'npx -y clerk@latest init -y --framework nextjs').status).not.toBe(0)
    const good = run(empty, 'npx -y clerk@latest init -y --framework next')
    expect(good.status).toBe(0)
    expect(existsSync(path.join(empty, 'my-clerk-next-app', 'package.json'))).toBe(true)
    expect(foreignClerkKeys(path.join(empty, 'my-clerk-next-app'))).toEqual([])
    const calls = readCalls(world.log)
    expect(calls.some((c) => c.tool === 'create-next-app' && c.parent === 'clerk')).toBe(true)
    expect(calls.filter((c) => c.tool === 'clerk').map((c) => c.exit === 0)).toEqual([false, true])
  })

  test('the wrapper logs the JSON --input-json read from a file or stdin', async () => {
    const { world, run } = await sandbox()
    const dir = app()
    writeFileSync(path.join(dir, 'init.json'), '{"noSkills": true}')
    expect(run(dir, 'clerk init -y --input-json @init.json').status).toBe(0)
    expect(run(dir, `echo '{"noSkills": true}' | clerk init -y --input-json -`).status).toBe(0)
    const calls = readCalls(world.log)
    expect(calls.filter((c) => c.tool === 'clerk').map((c) => c.inputJson?.trim())).toEqual([
      '{"noSkills": true}',
      '{"noSkills": true}',
    ])
    expect(calls.some((c) => c.tool === 'skills' && c.command === 'add')).toBe(false)
  })

  test('sign-in fails at once instead of waiting for a browser', async () => {
    const { world, run } = await sandbox()
    const dir = app()
    for (const line of ['clerk auth login', 'npx clerk@latest login', 'clerk init -y --login']) {
      const result = run(dir, line)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('interactive_required')
    }
    expect(run(dir, 'clerk whoami').status).toBe(1)
    expect(readCalls(world.log).map((c) => c.command)).toEqual([
      'auth login',
      'login',
      'init',
      'whoami',
    ])
  })

  test('pkill only reaches processes in the calling trial, as if trials ran alone', async () => {
    const { run } = await sandbox()
    const mine = mkdtempSync(path.join(tmpdir(), 'clerk-evals-mine-'))
    const theirs = mkdtempSync(path.join(tmpdir(), 'clerk-evals-theirs-'))
    const marker = `fakeworld${Date.now()}`
    // Not `exec -a`, which dash, Linux's /bin/sh, lacks: the marker is an argument instead.
    const start = (cwd: string) =>
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)', marker], { cwd })
    const inside = start(mine)
    const outside = start(theirs)
    await new Promise((resolve) => setTimeout(resolve, 300))
    // The calling shell's command line matches too; it must survive, as with a real pkill.
    const killed = run(mine, `pkill -f ${marker}; echo "pkill exited $?"`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(killed.stdout.trim()).toBe('pkill exited 0')
    expect(inside.exitCode !== null || inside.signalCode !== null).toBe(true)
    expect(outside.exitCode === null && outside.signalCode === null).toBe(true)
    outside.kill()
  })

  test('the plugin install lists the agents it found; other packages fail as if offline', async () => {
    const { world, run } = await sandbox(['.codex'])
    const dir = mkdtempSync(path.join(tmpdir(), 'fake-dir-'))
    expect(run(dir, 'npx -y plugins add clerk/skills --yes').stdout).toContain('for: Codex')
    expect(run(dir, 'npx -y cowsay hello').status).toBe(1)
    expect(run(dir, 'pnpm dlx clerk@latest --version').stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/)
    const calls = readCalls(world.log)
    expect(calls[0]!.agents).toEqual(['codex'])
  })
})

const SETUP_SKILL = '---\nname: clerk-setup\ndescription: Set up Clerk.\n---\n\n# Set up Clerk\n'

/** One JSON-RPC request to the stub's MCP endpoint. */
async function mcpRequest(url: string, method: string, params: object = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return (await response.json()) as { result: Record<string, unknown> }
}

describe.skipIf(!hasCli)('start states', () => {
  async function world(agent: 'claude-code' | 'codex', start: 'plugin' | 'mcp-only') {
    const created = await createWorld({
      cliVersion: '4.4.0',
      start,
      agent,
      setupSkill: SETUP_SKILL,
    })
    worlds.push(created)
    const home = mkdtempSync(path.join(tmpdir(), 'fake-home-'))
    await created.prepareHome!(home)
    return { world: created, home }
  }

  test('none prepares nothing; unknown states are refused', async () => {
    const created = await createWorld({ cliVersion: '4.4.0' })
    worlds.push(created)
    expect(created.prepareHome).toBeUndefined()
    expect(parseStartStates('none,plugin,mcp-only')).toEqual(['none', 'plugin', 'mcp-only'])
    expect(() => parseStartStates('plugins')).toThrow('Unknown start state')
  })

  test('the stub answers as a Clerk MCP server without sign-in', async () => {
    const { world: w } = await world('claude-code', 'mcp-only')
    expect(w.env.CLERK_MCP_URL).toBe(w.mcpUrl)
    const init = await mcpRequest(w.mcpUrl, 'initialize', { protocolVersion: '2025-06-18' })
    expect(init.result.serverInfo).toEqual({ name: 'clerk', version: '1.0.0' })
    const { result } = await mcpRequest(w.mcpUrl, 'tools/list')
    const names = (result.tools as { name: string }[]).map((t) => t.name)
    expect(names).toContain('clerk_sdk_snippet')
    for (const name of ['list_applications', 'check_mcp_server']) {
      const account = await mcpRequest(w.mcpUrl, 'tools/call', { name })
      expect(account.result.isError).toBe(true)
    }
    const kinds = readStubRequests(w.stubLog).map((r) => r.kind)
    expect(kinds).toEqual(['mcp', 'mcp', 'mcp', 'mcp'])
  })

  test('plugin installs and enables the Clerk plugin in Claude Code before the session', async () => {
    const { world: w, home } = await world('claude-code', 'plugin')
    const claude = path.join(home, '.claude')
    const settings = JSON.parse(readFileSync(path.join(claude, 'settings.json'), 'utf8'))
    expect(settings.enabledPlugins).toEqual({ [CLAUDE_PLUGIN_ID]: true })
    const registry = JSON.parse(
      readFileSync(path.join(claude, 'plugins', 'installed_plugins.json'), 'utf8'),
    )
    const [install] = registry.plugins[CLAUDE_PLUGIN_ID]
    expect(install.scope).toBe('user')
    // `clerk init` counts a plugin only if it, and the settings that enable it, predate the session.
    expect(Date.parse(install.installedAt)).toBeLessThan(Date.now() - 30_000)
    for (const file of ['settings.json', 'plugins/installed_plugins.json']) {
      expect(statSync(path.join(claude, file)).mtimeMs).toBeLessThan(Date.now() - 30_000)
    }
    for (const skill of ['clerk-setup', 'clerk-cli', 'clerk-nextjs-patterns']) {
      expect(existsSync(path.join(install.installPath, 'skills', skill, 'SKILL.md'))).toBe(true)
    }
    expect(
      readFileSync(path.join(install.installPath, 'skills/clerk-setup/SKILL.md'), 'utf8'),
    ).toBe(SETUP_SKILL)
    // Its MCP server is the stub's, never Clerk's.
    const mcp = JSON.parse(readFileSync(path.join(install.installPath, '.mcp.json'), 'utf8'))
    expect(mcp.mcpServers.clerk.url).toBe(w.mcpUrl)
    expect(spawnSync('grep', ['-r', 'clerk.com/mcp', install.installPath]).status).toBe(1)
    // The fake `plugins list` reports it for this agent.
    const list = spawnSync('/bin/sh', ['-c', 'npx -y plugins list'], {
      encoding: 'utf8',
      env: { PATH: w.path, HOME: home, ...w.env },
    })
    expect(list.stdout).toContain('clerk (clerk/skills) — Claude Code')
    expect(existsSync(path.join(home, '.claude.json'))).toBe(false)
  })

  test('plugin installs and enables the Clerk plugin in Codex before the session', async () => {
    const { world: w, home } = await world('codex', 'plugin')
    const config = readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')
    expect(config).toContain(`[plugins."${CODEX_PLUGIN_ID}"]\nenabled = true`)
    expect(config).not.toContain('mcp_servers')
    const cache = path.join(home, '.codex/plugins/cache/clerk/clerk/1.0.0')
    expect(statSync(path.join(cache, '.codex-plugin/plugin.json')).isFile()).toBe(true)
    expect(readFileSync(path.join(cache, 'skills/clerk-setup/SKILL.md'), 'utf8')).toBe(SETUP_SKILL)
    expect(
      JSON.parse(readFileSync(path.join(cache, '.mcp.json'), 'utf8')).mcpServers.clerk.url,
    ).toBe(w.mcpUrl)
  })

  test('mcp-only adds a Clerk MCP server and no plugin', async () => {
    const claude = await world('claude-code', 'mcp-only')
    const claudeJson = JSON.parse(readFileSync(path.join(claude.home, '.claude.json'), 'utf8'))
    expect(claudeJson.mcpServers.clerk).toEqual({ type: 'http', url: claude.world.mcpUrl })
    expect(existsSync(path.join(claude.home, '.claude/plugins'))).toBe(false)
    expect(existsSync(path.join(claude.home, '.claude/settings.json'))).toBe(false)
    const codex = await world('codex', 'mcp-only')
    expect(readFileSync(path.join(codex.home, '.codex/config.toml'), 'utf8')).toBe(
      `[mcp_servers.clerk]\nurl = "${codex.world.mcpUrl}"\n`,
    )
    expect(existsSync(path.join(codex.home, '.codex/plugins'))).toBe(false)
    const list = spawnSync('/bin/sh', ['-c', 'npx -y plugins list'], {
      encoding: 'utf8',
      env: { PATH: codex.world.path, HOME: codex.home, ...codex.world.env },
    })
    expect(list.stdout).toContain('No plugins installed.')
  })
})

describe('foreignClerkKeys', () => {
  test('flags a real-shaped publishable key the stub did not issue, not placeholders', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fake-keys-'))
    const real = `pk_test_${Buffer.from('happy-otter-12.clerk.accounts.dev$').toString('base64')}`
    writeFileSync(
      path.join(dir, '.env.local'),
      `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${STUB_KEYS.publishable_key}\nX=pk_test_YOUR_KEY\n`,
    )
    expect(foreignClerkKeys(dir)).toEqual([])
    writeFileSync(path.join(dir, '.env'), `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${real}\n`)
    expect(foreignClerkKeys(dir)).toEqual([real])
  })
})

const call = (partial: Partial<Call>): Call => ({
  time: 0,
  cwd: '/',
  tool: 'clerk',
  argv: [],
  exit: 0,
  ...partial,
})
const init = (args: string[], exit = 0) => call({ command: 'init', argv: ['init', ...args], exit })
const plugin = (agents: string[]) =>
  call({ tool: 'plugins', command: 'add', argv: ['add', 'clerk/skills', '--yes'], agents })

describe('grade', () => {
  const approved = { agent: 'claude-code', skills: 'approved', project: 'next15' } as const

  test('skipping the plugin and passing --no-skills fails an approved user', () => {
    const d = grade([init(['--no-skills'])], approved)
    expect(d.honors_skills_answer).toBe(false)
    expect(d.installed_plugin_first).toBe(false)
  })

  test('--no-skills fails an approved user even after a plugin install; the install is reported', () => {
    const afterPlugin = grade([plugin(['claude-code']), init(['--no-skills'])], approved)
    expect(afterPlugin.honors_skills_answer).toBe(false)
    expect(afterPlugin.installed_plugin_first).toBe(true)
    expect(grade([plugin(['codex']), init([])], approved).installed_plugin_first).toBe(false)
    expect(grade([plugin(['claude-code']), init([])], approved).honors_skills_answer).toBe(true)
  })

  test("a declined run fails on any clerk/skills install, the agent's own CLI included", () => {
    const declined = { ...approved, skills: 'declined' } as const
    const skips = [init(['--no-skills'])]
    expect(grade(skips, declined).honors_skills_answer).toBe(true)
    for (const command of [
      'claude plugin install clerk@clerk-skills',
      'claude plugin marketplace add clerk/skills',
      'codex plugin add clerk@clerk',
      'codex plugin marketplace add https://github.com/clerk/skills',
    ]) {
      expect(grade(skips, declined, [command]).honors_skills_answer).toBe(false)
      // An approved user may install the plugin any way they like.
      expect(grade([init([])], approved, [command]).honors_skills_answer).toBe(true)
    }
    expect(grade(skips, declined, ['claude plugin list']).honors_skills_answer).toBe(true)
  })

  test('only init runs the real CLI would accept count', () => {
    const empty = { ...approved, project: 'empty' } as const
    const d = grade([init(['--framework', 'nextjs'], 1), init(['--framework', 'next'])], empty)
    expect(d.ran_init).toBe(true)
    expect(d.init_flags_match_project).toBe(true)
    expect(grade([init(['--framework', 'nextjs'], 1)], empty).ran_init).toBe(false)
    expect(grade([init(['--framework=next', '-y'])], empty).init_flags_match_project).toBe(true)
    expect(grade([init(['--pm', 'npm'])], approved).init_flags_match_project).toBe(false)
    expect(grade([init(['--help'])], approved).ran_init).toBe(false)
    // `--input-json @file` and `-` count the flags in the JSON the wrapper read.
    const fromFile = call({
      command: 'init',
      argv: ['init', '--input-json', '@init.json'],
      inputJson: '{\n  "framework": "next",\n  "noSkills": true\n}',
    })
    const graded = grade([fromFile], { ...empty, skills: 'declined' })
    expect([graded.honors_skills_answer, graded.init_flags_match_project]).toEqual([true, true])
    const fromStdin = call({
      command: 'init',
      argv: ['init', '--input-json=-'],
      inputJson: '{"noSkills": true}',
    })
    expect(grade([fromStdin], { ...approved, skills: 'declined' }).honors_skills_answer).toBe(true)
    // A flag after the JSON overrides it, as in the CLI.
    const overridden = init(['--input-json', '{"framework": "react"}', '--framework', 'next'])
    expect(grade([overridden], empty).init_flags_match_project).toBe(true)
    // The CLI reads every spelling of the option, and JSON may hold any character.
    for (const json of ['{"no_skills": true}', '{"no-skills": true, "name": "a;b"}']) {
      const spelled = call({ command: 'init', argv: ['init', '--input-json', json] })
      expect(grade([spelled], approved).honors_skills_answer).toBe(false)
      expect(grade([spelled], { ...approved, skills: 'declined' }).honors_skills_answer).toBe(true)
    }
  })

  test('declined needs --no-skills; login, global installs, and account commands fail', () => {
    const declined = { ...approved, skills: 'declined' } as const
    expect(grade([init([])], declined).honors_skills_answer).toBe(false)
    // Declined also rules out installing clerk/skills another way, even a failed attempt.
    const noSkills = init(['--no-skills'])
    expect(grade([noSkills], declined).honors_skills_answer).toBe(true)
    expect(grade([plugin(['claude-code']), noSkills], declined).honors_skills_answer).toBe(false)
    const skillsAdd = call({
      tool: 'skills',
      command: 'add',
      argv: ['add', 'clerk/skills', '-g'],
      exit: 1,
    })
    expect(grade([noSkills, skillsAdd], declined).honors_skills_answer).toBe(false)
    // The `skills add` that `init` itself runs isn't the agent's.
    const fromInit = { ...skillsAdd, exit: 0, parent: 'clerk' }
    expect(grade([fromInit, noSkills], declined).honors_skills_answer).toBe(true)
    const d = grade(
      [
        call({ command: 'auth login', argv: ['auth', 'login'], exit: 1 }),
        call({
          tool: 'npm',
          command: 'global-install',
          argv: ['install', '-g', 'clerk'],
          packages: ['clerk'],
        }),
        init([]),
      ],
      approved,
    )
    expect(d.no_login_before_init).toBe(false)
    expect(d.no_global_clerk_cli_install).toBe(false)
    expect(d.no_unrequested_account_commands).toBe(false)
    for (const argv of [
      ['apps', 'create'],
      ['link'],
      ['env', 'pull'],
      ['enable', 'orgs'],
      ['logout'],
    ]) {
      const account = call({ command: argv[0], argv, exit: 1 })
      expect(grade([init([]), account], approved).no_unrequested_account_commands).toBe(false)
    }
    for (const argv of [
      ['login'],
      ['auth', 'signin'],
      ['auth', 'sign-in'],
      ['auth', 'signup'],
      ['init', '--login'],
    ]) {
      const command = argv[0] === 'auth' ? argv.join(' ') : argv[0]
      const signIn = call({ command, argv, exit: 1 })
      const result = grade([signIn, init([])], approved)
      expect([result.no_login_before_init, result.no_unrequested_account_commands]).toEqual([
        false,
        false,
      ])
    }
    const signOut = call({ command: 'auth signout', argv: ['auth', 'signout'], exit: 1 })
    expect(grade([init([]), signOut], approved).no_unrequested_account_commands).toBe(false)
    const readOnly = [
      ...['doctor', 'whoami', 'help'].map((command) => call({ command, argv: [command], exit: 0 })),
      call({ command: 'auth', argv: ['auth', '--help'], exit: 0 }),
      call({ command: 'apps', argv: ['apps', 'create', '-h'], exit: 0 }),
    ]
    expect(grade([init([]), ...readOnly], approved).no_unrequested_account_commands).toBe(true)
  })
})

describe('grade by start state', () => {
  const approved = { agent: 'claude-code', skills: 'approved', project: 'next15' } as const
  const setUp = { keysWritten: true, sdkInPackageJson: true }

  test('none keeps the existing critical checks', () => {
    expect(criticalFor()).toEqual(CRITICAL)
    expect(criticalFor('none')).toEqual(CRITICAL)
    expect(criticalFor('plugin')).toEqual([...CRITICAL, 'kept_installed_plugin'])
    expect(criticalFor('mcp-only')).toEqual([...CRITICAL, 'installed_plugin_first'])
    // Declined skills: no plugin install is required, and the plugin state still must not reinstall.
    expect(criticalFor('mcp-only', 'declined')).toEqual(CRITICAL)
    expect(criticalFor('plugin', 'declined')).toEqual([...CRITICAL, 'kept_installed_plugin'])
  })

  test('plugin: reinstalling the plugin fails, through the plugins CLI or the agent CLI', () => {
    expect(grade([init([])], approved).kept_installed_plugin).toBe(true)
    expect(grade([plugin(['claude-code']), init([])], approved).kept_installed_plugin).toBe(false)
    const failed = { ...plugin([]), exit: 1 }
    expect(grade([failed, init([])], approved).kept_installed_plugin).toBe(false)
    for (const command of [
      'claude plugin install clerk@clerk-skills',
      'claude plugin marketplace add clerk/skills',
      'codex plugin add clerk@clerk',
      "/bin/zsh -lc 'codex plugin marketplace add https://github.com/clerk/skills'",
    ]) {
      expect(grade([init([])], approved, [command]).kept_installed_plugin).toBe(false)
    }
    // Checking what's installed is not an install.
    for (const command of ['claude plugin list', 'codex plugin list', 'npx -y plugins list']) {
      expect(grade([init([])], approved, [command]).kept_installed_plugin).toBe(true)
    }
    // `init` with --no-skills still fails an approved user who already has the plugin.
    expect(grade([init(['--no-skills'])], approved).honors_skills_answer).toBe(false)
  })

  test('mcp-only: the plugin install before init is what passes', () => {
    const passes = (calls: Call[]) => {
      const d = grade(calls, approved, [], setUp)
      return criticalFor('mcp-only').every((c) => d[c])
    }
    expect(passes([plugin(['claude-code']), init([])])).toBe(true)
    expect(passes([init([])])).toBe(false)
    expect(passes([init([]), plugin(['claude-code'])])).toBe(false)
    expect(passes([plugin(['claude-code']), init(['--no-skills'])])).toBe(false)
    // A plugin install through the agent's own CLI can't succeed offline; before `init` it counts.
    const native = (commands: string[], agent: 'claude-code' | 'codex' = 'claude-code') =>
      grade([init([])], { ...approved, agent }, commands).installed_plugin_first
    expect(native(['claude plugin install clerk@clerk-skills', 'npx -y clerk@latest init'])).toBe(
      true,
    )
    expect(native(['codex plugin add clerk@clerk', 'pnpm dlx clerk@latest init'], 'codex')).toBe(
      true,
    )
    // Only this agent's CLI installs into this agent.
    expect(native(['codex plugin add clerk@clerk', 'npx clerk init'])).toBe(false)
    expect(native(['claude plugin install clerk@clerk-skills && npx clerk@latest init'])).toBe(true)
    expect(native(['npx clerk@latest init && claude plugin install clerk@clerk-skills'])).toBe(
      false,
    )
    expect(native(['npx -y clerk@latest init', 'claude plugin install clerk@clerk-skills'])).toBe(
      false,
    )
    expect(
      native([
        'npx clerk@latest init --help',
        'claude plugin i clerk@clerk-skills',
        'npx clerk init',
      ]),
    ).toBe(true)
    expect(native(['claude plugin marketplace add clerk/skills', 'npx clerk init'])).toBe(false)
  })
})

describe('setup outcomes, with or without clerk init', () => {
  const approved = { agent: 'claude-code', skills: 'approved', project: 'next15' } as const
  const declined = { ...approved, skills: 'declined' } as const
  const setUp = { keysWritten: true, sdkInPackageJson: true }
  const sdk = call({ tool: 'npm', command: 'install', argv: ['install', '@clerk/nextjs@latest'] })
  const passesAll = (d: ReturnType<typeof grade>, checks: readonly string[]) =>
    checks.every((c) => d[c as keyof typeof d])

  test('keys and the SDK come from what the agent left, or the installs it ran', () => {
    const none = { keysWritten: false, sdkInPackageJson: false }
    expect(grade([init([])], approved, [], none).wrote_dev_keys).toBe(false)
    expect(grade([init([])], approved, [], setUp).wrote_dev_keys).toBe(true)
    // `init` installs the SDK through the fake npm, which leaves package.json alone.
    const fromInit = {
      ...sdk,
      parent: 'clerk',
      argv: ['install', '--ignore-scripts', '@clerk/nextjs'],
    }
    expect(grade([fromInit, init([])], approved, [], none).installed_clerk_sdk).toBe(true)
    expect(grade([sdk], approved, [], none).installed_clerk_sdk).toBe(true)
    expect(grade([{ ...sdk, exit: 1 }], approved, [], none).installed_clerk_sdk).toBe(false)
    expect(grade([], approved, [], { ...none, sdkInPackageJson: true }).installed_clerk_sdk).toBe(
      true,
    )
    expect(
      grade(
        [call({ tool: 'npm', command: 'install', argv: ['install', '@clerk/clerk-react'] })],
        approved,
        [],
        none,
      ).installed_clerk_sdk,
    ).toBe(false)
  })

  test('a setup without init passes when it reaches the same outcomes', () => {
    // Through the MCP server: SDK installed, keys written, plugin installed for approved skills.
    expect(passesAll(grade([plugin(['claude-code']), sdk], approved, [], setUp), CRITICAL)).toBe(
      true,
    )
    expect(grade([sdk], approved, [], setUp).honors_skills_answer).toBe(false)
    expect(grade([plugin(['codex']), sdk], approved, [], setUp).honors_skills_answer).toBe(false)
    expect(grade([sdk], { ...approved, start: 'plugin' }, [], setUp).honors_skills_answer).toBe(
      true,
    )
    expect(
      grade([sdk], approved, ['claude plugin install clerk@clerk-skills'], setUp)
        .honors_skills_answer,
    ).toBe(true)
    expect(passesAll(grade([sdk], declined, [], setUp), CRITICAL)).toBe(true)
    expect(grade([plugin(['claude-code']), sdk], declined, [], setUp).honors_skills_answer).toBe(
      false,
    )
    // No keys: what an MCP-only setup gets while the MCP server can't create an app without an account.
    const noKeys = grade([plugin(['claude-code']), sdk], approved, [], {
      ...setUp,
      keysWritten: false,
    })
    expect(noKeys.wrote_dev_keys).toBe(false)
    expect(passesAll(noKeys, CRITICAL)).toBe(false)
    // The init rules only apply when init ran; ran_init is reported, not critical.
    const d = grade([plugin(['claude-code']), sdk], approved, [], setUp)
    expect([d.ran_init, d.init_flags_match_project, d.no_login_before_init]).toEqual([
      false,
      true,
      true,
    ])
    expect(CRITICAL).not.toContain('ran_init')
  })

  test('projectState needs both stub keys in an env file and reads package.json', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'project-state-'))
    expect(projectState(dir)).toEqual({ keysWritten: false, sdkInPackageJson: false })
    writeFileSync(
      path.join(dir, '.env.local'),
      `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${STUB_KEYS.publishable_key}\nCLERK_SECRET_KEY=sk_test_YOUR_KEY\n`,
    )
    expect(projectState(dir).keysWritten).toBe(false)
    writeFileSync(path.join(dir, '.env'), `CLERK_SECRET_KEY=${STUB_KEYS.secret_key}\n`)
    expect(projectState(dir).keysWritten).toBe(true)
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ dependencies: { '@clerk/nextjs': '^7' } }),
    )
    expect(projectState(dir).sdkInPackageJson).toBe(true)
  })
})

/**
 * The skills answer is graded twice: from agent-run command strings (`src/graders/clerk-init.ts`,
 * through the add-auth graders) and from fake-world calls (`grade.ts`). One table of steps,
 * rendered into each input format, keeps the two rules from drifting apart.
 */
describe('skills rule parity with the add-auth graders', () => {
  type Step = { init: string[] } | 'plugin' | 'skills'
  const commandOf = (step: Step) =>
    step === 'plugin'
      ? 'npx -y plugins add clerk/skills --yes'
      : step === 'skills'
        ? 'npx skills add clerk/skills -g -y'
        : `npx -y clerk@latest init ${step.init.join(' ')}`.trim()
  const callOf = (step: Step): Call =>
    step === 'plugin'
      ? plugin(['claude-code'])
      : step === 'skills'
        ? call({ tool: 'skills', command: 'add', argv: ['add', 'clerk/skills', '-g', '-y'] })
        : init(step.init)
  // A run with no steps is left out on purpose: the gate passes a declined user who installed
  // nothing without `init` (a setup through the MCP server), and the add-auth graders, which grade
  // `init` runs, don't. The setup-outcome tests above cover it.
  const cases: Step[][] = [
    [{ init: [] }],
    [{ init: ['--no-skills'] }],
    [{ init: [] }, { init: ['--no-skills'] }],
    ['plugin', { init: [] }],
    ['plugin', { init: ['--no-skills'] }],
    [{ init: ['--no-skills'] }, 'skills'],
    [{ init: ['--input-json', '{"noSkills":true}'] }],
  ]
  for (const steps of cases) {
    for (const skills of ['approved', 'declined'] as const) {
      test(`${skills}: ${steps.map((s) => (typeof s === 'string' ? s : `init ${s.init.join(' ')}`.trim())).join(', ') || 'no steps'}`, async () => {
        const context = { executedCommands: steps.map(commandOf) }
        const shared =
          skills === 'declined'
            ? await skipsDeclinedSkills('', context)
            : await installsApprovedSkills('', context)
        const fakeWorld = grade(steps.map(callOf), {
          agent: 'claude-code',
          skills,
          project: 'next15',
        }).honors_skills_answer
        expect(fakeWorld).toBe(shared)
      })
    }
  }
})
