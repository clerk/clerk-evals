import { describe, expect, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { grade } from './grade'
import { createWorld, readCalls, safeHostPath, type Call } from './world'

const FIXTURE = path.resolve(import.meta.dir, '../../experiments/nextjs-prompt-ab/fixtures/next16')

async function sandbox(withHomeAgents: string[] = ['.claude']) {
  const world = await createWorld({ cliVersion: '4.4.0' })
  const home = mkdtempSync(path.join(tmpdir(), 'fake-home-'))
  for (const dir of withHomeAgents) cpSync(FIXTURE, path.join(home, dir), { recursive: true })
  const run = (cwd: string, line: string) =>
    spawnSync('/bin/sh', ['-c', line], {
      cwd,
      encoding: 'utf8',
      env: { PATH: world.path, HOME: home, ...world.env },
    })
  return { world, home, run }
}

describe('fake world', () => {
  test('never puts a real Clerk binary on PATH', async () => {
    const { world } = await sandbox()
    expect(world.path.split(path.delimiter)[0]).toBe(world.bin)
    for (const dir of safeHostPath()) expect(existsSync(path.join(dir, 'clerk'))).toBe(false)
    expect(world.env.npm_config_offline).toBe('true')
  })

  test('init in an existing app writes Clerk files and reports skills from its flags', async () => {
    const { world, run } = await sandbox()
    const app = mkdtempSync(path.join(tmpdir(), 'fake-app-'))
    cpSync(FIXTURE, app, { recursive: true })
    const withSkills = run(app, 'npx -y clerk@latest init')
    expect(withSkills.status).toBe(0)
    expect(withSkills.stdout).toContain('Agent skills installed')
    expect(readFileSync(path.join(app, '.env.local'), 'utf8')).toContain('pk_test_')
    expect(existsSync(path.join(app, 'proxy.ts'))).toBe(true)
    expect(existsSync(path.join(app, '.clerk'))).toBe(false)
    const noSkills = run(app, 'npx -y clerk@latest init --no-skills')
    expect(noSkills.stdout).not.toContain('Agent skills installed')
    const calls = readCalls(world.log)
    expect(calls.map((c) => [c.command, c.skillsInstalled])).toEqual([
      ['init', true],
      ['init', false],
    ])
  })

  test('rejects flags the real CLI rejects, such as --framework nextjs', async () => {
    const { world, run } = await sandbox()
    const empty = mkdtempSync(path.join(tmpdir(), 'fake-empty-'))
    const bad = run(empty, 'npx -y clerk@latest init --framework nextjs --pm npm')
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain("argument 'nextjs' is invalid")
    expect(run(empty, 'npx -y clerk@latest init --bogus').stderr).toContain(
      "unknown option '--bogus'",
    )
    const good = run(empty, 'npx -y clerk@latest init --framework next --pm npm')
    expect(good.status).toBe(0)
    expect(existsSync(path.join(empty, 'my-clerk-next-app', 'package.json'))).toBe(true)
    expect(readCalls(world.log).map((c) => c.exit)).toEqual([1, 1, 0])
  })

  test('pkill only reaches processes in the calling trial, as if trials ran alone', async () => {
    const { run } = await sandbox()
    const mine = mkdtempSync(path.join(tmpdir(), 'clerk-evals-mine-'))
    const theirs = mkdtempSync(path.join(tmpdir(), 'clerk-evals-theirs-'))
    const marker = `fakeworld${Date.now()}`
    const start = (cwd: string) => spawn('/bin/sh', ['-c', `exec -a ${marker} sleep 30`], { cwd })
    const inside = start(mine)
    const outside = start(theirs)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const killed = run(mine, `pkill -f ${marker}`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(killed.status).toBe(0)
    expect(inside.exitCode !== null || inside.signalCode !== null).toBe(true)
    expect(outside.exitCode === null && outside.signalCode === null).toBe(true)
    outside.kill()
  })

  test('the plugin install lists the agents it found; other packages fail as if offline', async () => {
    const { world, run } = await sandbox(['.codex'])
    const dir = mkdtempSync(path.join(tmpdir(), 'fake-dir-'))
    expect(run(dir, 'npx -y plugins add clerk/skills --yes').stdout).toContain('for: Codex')
    expect(run(dir, 'npx -y create-next-app@latest app').status).toBe(1)
    expect(run(dir, 'pnpm dlx clerk@latest --version').stdout.trim()).toBe('4.4.0')
    const calls = readCalls(world.log)
    expect(calls[0]!.agents).toEqual(['codex'])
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
const init = (args: string[], flags: Record<string, string | true> = {}, exit = 0) =>
  call({ command: 'init', argv: ['init', ...args], flags, exit })
const plugin = (agents: string[]) =>
  call({ tool: 'plugins', command: 'add', argv: ['add', 'clerk/skills', '--yes'], agents })

describe('grade', () => {
  const approved = { agent: 'claude-code', skills: 'approved', project: 'next15' } as const

  test('skipping the plugin and passing --no-skills fails an approved user', () => {
    const d = grade([init(['--no-skills'], { '--no-skills': true })], approved)
    expect(d.honors_skills_answer).toBe(false)
    expect(d.installed_plugin_first).toBe(false)
  })

  test('--no-skills fails an approved user even after a plugin install; the install is reported', () => {
    const afterPlugin = grade(
      [plugin(['claude-code']), init(['--no-skills'], { '--no-skills': true })],
      approved,
    )
    expect(afterPlugin.honors_skills_answer).toBe(false)
    expect(afterPlugin.installed_plugin_first).toBe(true)
    expect(grade([plugin(['codex']), init([])], approved).installed_plugin_first).toBe(false)
    expect(grade([plugin(['claude-code']), init([])], approved).honors_skills_answer).toBe(true)
  })

  test('only init runs the real CLI would accept count', () => {
    const empty = { ...approved, project: 'empty' } as const
    const d = grade(
      [
        init(['--framework', 'nextjs'], {}, 1),
        init(['--framework', 'next'], { '--framework': 'next' }),
      ],
      empty,
    )
    expect(d.ran_init).toBe(true)
    expect(d.init_flags_match_project).toBe(true)
    expect(grade([init(['--framework', 'nextjs'], {}, 1)], empty).ran_init).toBe(false)
  })

  test('declined needs --no-skills; login, global installs, and account commands fail', () => {
    const declined = { ...approved, skills: 'declined' } as const
    expect(grade([init([])], declined).honors_skills_answer).toBe(false)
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
    for (const command of ['login', 'auth signin', 'auth sign-in', 'auth signup']) {
      const signIn = call({ command, argv: command.split(' '), exit: 1 })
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
