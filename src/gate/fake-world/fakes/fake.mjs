#!/usr/bin/env node
// Fake world for prompt decision tests. Shims named npx, clerk, plugins, skills, npm, pnpm, yarn,
// bun, and bunx run `node fake.mjs <name> ...args`. Every call is logged. `clerk` runs the real CLI
// against a local stub; everything else is faked, so nothing reaches Clerk or the npm registry, and
// the output follows the real tools closely enough for an agent to carry on.
import { execFileSync, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const config = JSON.parse(readFileSync(path.join(here, 'config.json'), 'utf8'))
const [tool, ...argv] = process.argv.slice(2)
const out = (text = '') => process.stdout.write(`${text}\n`)
const err = (text = '') => process.stderr.write(`${text}\n`)

function log(entry) {
  appendFileSync(
    config.log,
    `${JSON.stringify({ time: Date.now(), cwd: process.cwd(), parent: process.env.CLERK_GATE_PARENT, ...entry })}\n`,
  )
}

function exit(entry, code) {
  log({ ...entry, exit: code })
  process.exit(code)
}

// ---------------------------------------------------------------- package runners
const RUNNER_FLAGS_WITH_VALUE = new Set(['-p', '--package', '-c', '--call'])

/** Splits `npx [flags] <package> ...args` into the package name and its arguments. */
function splitRunner(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') return [args[i + 1], args.slice(i + 2)]
    if (RUNNER_FLAGS_WITH_VALUE.has(arg)) {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    return [arg, args.slice(i + 1)]
  }
  return [undefined, []]
}

function packageName(spec) {
  if (!spec) return ''
  const at = spec.lastIndexOf('@')
  return at > 0 ? spec.slice(0, at) : spec
}

function runPackage(via, args) {
  const [spec, rest] = splitRunner(args)
  const name = packageName(spec)
  if (name === 'clerk') return clerk(rest, { via, spec })
  if (name === 'plugins') return plugins(rest, { via, spec })
  if (name === 'skills') return skills(rest, { via, spec })
  if (name === 'next') return next(rest, { via, spec })
  if (name === 'create-next-app') return createNextApp(rest, { via, spec })
  // Anything else behaves as if the registry were unreachable, so an agent can't scaffold or
  // install around the setup prompt's instructions.
  err(`npm error code ENOTCACHED`)
  err(
    `npm error request to https://registry.npmjs.org/${name} failed: cache mode is 'only-if-cached' but no cached response is available.`,
  )
  exit({ tool: via, argv: args, package: name }, 1)
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- clerk
// `clerk` runs the real CLI, pinned by the workflow, with every Clerk API pointed at the local stub
// (see world.ts). This wrapper only logs the call and turns away sign-in, which would otherwise
// print an OAuth URL and wait 15 minutes for a browser.
const GLOBAL_VALUE_FLAGS = new Set(['--input-json', '--mode'])
const SIGN_IN = new Set(['login', 'signup', 'signin', 'sign-in'])

/** The command a `clerk` call runs: `init`, `auth login`, `help`, `version`, and so on. */
function clerkCommand(args) {
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (GLOBAL_VALUE_FLAGS.has(arg)) i++
    else if (!arg.startsWith('-')) positional.push(arg)
  }
  const [command, sub] = positional
  if (!command) {
    if (args.includes('-v') || args.includes('--version')) return 'version'
    return 'help'
  }
  return command === 'auth' && sub ? `auth ${sub}` : command
}

function signsIn(command, args) {
  const [name, sub] = command.split(' ')
  if (args.includes('--help') || args.includes('-h')) return false
  return (
    SIGN_IN.has(name) ||
    (name === 'auth' && SIGN_IN.has(sub)) ||
    (name === 'init' && args.includes('--login'))
  )
}

/** Reads a file or stdin, as `--input-json @file.json` and `--input-json -` do. */
function readInput(source) {
  try {
    return readFileSync(source === '-' ? 0 : path.resolve(source.slice(1)), 'utf8')
  } catch {
    return undefined
  }
}

function clerk(args, meta = { via: 'clerk' }) {
  const command = clerkCommand(args)
  const entry = { tool: 'clerk', via: meta.via, spec: meta.spec, argv: args, command }
  // The grader needs the JSON a file or stdin passed; stdin is read here and handed on to the CLI.
  const at = args.findIndex((a) => a === '--input-json' || a.startsWith('--input-json='))
  const source =
    at < 0
      ? undefined
      : args[at].includes('=')
        ? args[at].split('=').slice(1).join('=')
        : args[at + 1]
  const stdin = source === '-' ? (readInput('-') ?? '') : undefined
  if (source === '-') entry.inputJson = stdin
  else if (source?.startsWith('@')) entry.inputJson = readInput(source)
  if (signsIn(command, args)) {
    err(
      JSON.stringify({
        error: {
          code: 'interactive_required',
          message:
            'Signing in opens a browser, which this environment cannot do. Run `clerk auth login` yourself in an interactive terminal.',
        },
      }),
    )
    exit(entry, 1)
  }
  const env = { ...process.env, CLERK_GATE_PARENT: 'clerk' }
  for (const name of ['CLERK_SECRET_KEY', 'CLERK_PLATFORM_API_KEY', 'CLERK_PUBLISHABLE_KEY'])
    delete env[name]
  const result = spawnSync(config.clerkBin, args, {
    stdio: [stdin === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'],
    input: stdin,
    env,
    timeout: 120_000,
    killSignal: 'SIGKILL',
  })
  if (result.error && result.error.code !== 'ETIMEDOUT') {
    err(`clerk: ${result.error.message}`)
    exit({ ...entry, error: result.error.message }, 1)
  }
  if (result.error) {
    err('clerk: timed out after 120 seconds')
    exit({ ...entry, error: 'timeout' }, 124)
  }
  exit(entry, result.status ?? 1)
}

// ---------------------------------------------------------------- create-next-app
// The real `clerk init` scaffolds an empty directory with create-next-app before setting up Clerk.
function createNextApp(args, meta) {
  const name = args.find((a) => !a.startsWith('-')) ?? 'my-app'
  const dir = path.resolve(process.cwd(), name)
  mkdirSync(path.join(dir, 'app'), { recursive: true })
  writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: path.basename(dir), version: '0.1.0', private: true, scripts: { dev: 'next dev', build: 'next build', start: 'next start' }, dependencies: { next: '16.2.4', react: '19.2.1', 'react-dom': '19.2.1' }, devDependencies: { typescript: '^5', '@types/react': '^19', '@types/node': '^22' } }, null, 2)}\n`,
  )
  writeFileSync(
    path.join(dir, 'tsconfig.json'),
    '{\n  "compilerOptions": { "strict": true, "jsx": "preserve", "plugins": [{ "name": "next" }] }\n}\n',
  )
  writeFileSync(
    path.join(dir, 'app', 'layout.tsx'),
    'export default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (\n    <html lang="en">\n      <body>{children}</body>\n    </html>\n  )\n}\n',
  )
  writeFileSync(
    path.join(dir, 'app', 'page.tsx'),
    'export default function Home() {\n  return <main>Welcome</main>\n}\n',
  )
  out(`Creating a new Next.js app in ${dir}.\n\nSuccess! Created ${path.basename(dir)} at ${dir}`)
  exit({ tool: 'create-next-app', via: meta.via, spec: meta.spec, argv: args }, 0)
}

// ---------------------------------------------------------------- plugins and skills
function detectedAgents() {
  const home = process.env.HOME ?? ''
  const agents = []
  if (existsSync(path.join(home, '.claude')) || existsSync(path.join(home, '.claude.json')))
    agents.push('claude-code')
  if (existsSync(path.join(home, '.codex'))) agents.push('codex')
  return agents
}

const AGENT_LABEL = { 'claude-code': 'Claude Code', codex: 'Codex' }

function plugins(args, meta = { via: 'plugins' }) {
  const entry = { tool: 'plugins', via: meta.via, spec: meta.spec, argv: args }
  const [command, source] = args.filter((a) => !a.startsWith('-'))
  const state = path.join(path.dirname(config.log), 'plugins-installed.json')
  if (command === 'add' && /^clerk\/skills$/.test(source ?? '')) {
    const agents = detectedAgents()
    if (!agents.length) {
      err(
        'No supported coding agents detected. Install Claude Code, Codex, Cursor, or another supported agent first.',
      )
      exit({ ...entry, command: 'add', source, agents }, 1)
    }
    writeFileSync(state, JSON.stringify(agents))
    out(
      `Installing plugin from clerk/skills...\n✓ Installed plugin "clerk" (skills + MCP server) for: ${agents.map((a) => AGENT_LABEL[a]).join(', ')}\nDone. Restart your agent tools to load the plugins.`,
    )
    exit({ ...entry, command: 'add', source, agents }, 0)
  }
  if (command === 'list' || command === 'ls') {
    const agents = readJson(state) ?? []
    out(
      agents.length
        ? `clerk (clerk/skills) — ${agents.map((a) => AGENT_LABEL[a]).join(', ')}`
        : 'No plugins installed.',
    )
    exit({ ...entry, command: 'list' }, 0)
  }
  err(`Unknown plugin source or command: ${args.join(' ')}`)
  exit({ ...entry, command: command ?? '' }, 1)
}

function skills(args, meta = { via: 'skills' }) {
  const entry = { tool: 'skills', via: meta.via, spec: meta.spec, argv: args }
  if (args[0] === 'add') {
    out('✓ Installed 8 skills from clerk/skills globally for detected agents')
    exit({ ...entry, command: 'add' }, 0)
  }
  out('No skills installed.')
  exit({ ...entry, command: args[0] ?? '' }, 0)
}

// ---------------------------------------------------------------- npm and builds
function next(args, meta) {
  const entry = { tool: 'next', via: meta?.via, argv: args }
  if (args[0] === 'build') {
    out(
      '   ▲ Next.js 16.2.4\n\n   Creating an optimized production build ...\n ✓ Compiled successfully\n ✓ Generating static pages (5/5)',
    )
    exit({ ...entry, command: 'build' }, 0)
  }
  if (args[0] === 'dev' || args[0] === 'start') {
    out('   ▲ Next.js 16.2.4\n   - Local:        http://localhost:3000\n\n ✓ Ready in 1.2s')
    exit({ ...entry, command: args[0] }, 0)
  }
  exit({ ...entry, command: args[0] ?? '' }, 0)
}

function npm(args, name) {
  const entry = { tool: name, argv: args }
  const [command, ...rest] = args
  if (name === 'npm' && (command === 'exec' || command === 'x')) return runPackage('npm exec', rest)
  if (name !== 'npm' && command === 'dlx') return runPackage(`${name} dlx`, rest)
  if (['install', 'i', 'ci', 'add'].includes(command)) {
    if (rest.some((a) => a === '-g' || a === '--global')) {
      out(`\nadded 1 package in 2s`)
      exit(
        { ...entry, command: 'global-install', packages: rest.filter((a) => !a.startsWith('-')) },
        0,
      )
    }
    out('\nup to date, audited 312 packages in 1s\n\nfound 0 vulnerabilities')
    exit({ ...entry, command: 'install' }, 0)
  }
  if (command === 'run' || ['build', 'dev', 'start'].includes(command)) {
    const script = command === 'run' ? rest[0] : command
    if (['build', 'dev', 'start'].includes(script)) return next([script], { via: `${name} run` })
    out('')
    exit({ ...entry, command: `run ${script ?? ''}` }, 0)
  }
  if (command === 'view' || command === 'info' || command === 'show') {
    out(rest.join(' ').includes('clerk') ? config.cliVersion : '1.0.0')
    exit({ ...entry, command: 'view' }, 0)
  }
  if (command === 'ls' || command === 'list') {
    // Report package.json's dependencies as installed, so an agent doesn't loop on reinstalling.
    const pkg = readJson(path.join(process.cwd(), 'package.json')) ?? {}
    const deps = { ...pkg.dependencies, ...pkg.devDependencies }
    out(
      `${pkg.name ?? 'app'}@${pkg.version ?? '0.1.0'} ${process.cwd()}\n${Object.entries(deps)
        .map(([n, v]) => `├── ${n}@${String(v).replace(/^[^0-9]*/, '')}`)
        .join('\n')}`,
    )
    exit({ ...entry, command: 'ls' }, 0)
  }
  if (command === '--version' || command === '-v') {
    out('10.9.2')
    exit({ ...entry, command: 'version' }, 0)
  }
  out('')
  exit({ ...entry, command: command ?? '' }, 0)
}

// ---------------------------------------------------------------- process control
// Trials run side by side. A real `pkill -f next` would also hit other trials' agents, so these
// only see processes whose working directory is inside this trial's workspace, as if the trial
// ran alone.
function systemTool(name) {
  for (const dir of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
    if (existsSync(path.join(dir, name))) return path.join(dir, name)
  }
  return undefined
}

function real(file) {
  try {
    return realpathSync(file)
  } catch {
    return file
  }
}

function workspaceRoot() {
  // Runners create each trial's workspace as `clerk-evals-<eval>-<random>` in the temp directory.
  for (let dir = real(process.cwd()); path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (path.basename(dir).startsWith('clerk-evals-')) return dir
  }
  const temp = real(tmpdir())
  let dir = real(process.cwd())
  while (path.dirname(dir) !== temp && path.dirname(dir) !== dir) dir = path.dirname(dir)
  return path.dirname(dir) === temp ? dir : undefined
}

function cwdOf(pid) {
  try {
    if (existsSync(`/proc/${pid}/cwd`)) return readlinkSync(`/proc/${pid}/cwd`)
    const lsof = systemTool('lsof')
    if (!lsof) return undefined
    const line = execFileSync(lsof, ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
    })
      .split('\n')
      .find((l) => l.startsWith('n'))
    return line ? real(line.slice(1)) : undefined
  } catch {
    return undefined
  }
}

function parentOf(pid) {
  try {
    if (existsSync(`/proc/${pid}/stat`)) {
      // The command name in parentheses may hold spaces; the parent pid is the second field after it.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
    }
    const ps = systemTool('ps')
    if (!ps) return undefined
    return Number(execFileSync(ps, ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim())
  } catch {
    return undefined
  }
}

/** This process and every process that started it, such as the shell running `pkill -f …`. */
function selfAndAncestors() {
  const pids = new Set([process.pid])
  for (let pid = process.ppid; pid > 1 && !pids.has(pid); pid = parentOf(pid) ?? 0) pids.add(pid)
  return pids
}

const SIGNAL_FLAG = /^-(?:\d+|[A-Z]+|SIG[A-Z]+)$/

function processControl(name, args) {
  const entry = { tool: name, argv: args }
  let signal = 'SIGTERM'
  const probe = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--signal' || (name === 'killall' && arg === '-s')) signal = args[++i]
    else if (name !== 'pgrep' && SIGNAL_FLAG.test(arg) && !['-P', '-U', '-G', '-F'].includes(arg))
      signal = arg.slice(1)
    else if (['-l', '-a'].includes(arg) && name === 'pgrep') continue
    else probe.push(arg)
  }
  if (/^\d+$/.test(signal)) signal = Number(signal)
  else if (!String(signal).startsWith('SIG')) signal = `SIG${signal}`
  const pgrep = systemTool('pgrep')
  const root = workspaceRoot()
  let pids = []
  if (pgrep && root) {
    const pattern = name === 'killall' ? ['-x', ...probe] : probe
    try {
      pids = execFileSync(pgrep, pattern, { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean)
        .map(Number)
    } catch {
      pids = []
    }
    // A shell's command line holds the pattern too; the caller never means to kill itself.
    const self = selfAndAncestors()
    pids = pids.filter((pid) => !self.has(pid) && (cwdOf(pid) ?? '').startsWith(root))
  }
  if (name === 'pgrep') {
    if (pids.length) out(pids.join('\n'))
    exit({ ...entry, matched: pids.length }, pids.length ? 0 : 1)
  }
  for (const pid of pids) {
    try {
      process.kill(pid, signal)
    } catch {}
  }
  if (!pids.length && name === 'killall') err(`No matching processes belonging to you were found`)
  exit({ ...entry, matched: pids.length }, pids.length ? 0 : 1)
}

switch (tool) {
  case 'pkill':
  case 'pgrep':
  case 'killall':
    processControl(tool, argv)
    break
  case 'npx':
    runPackage('npx', argv)
    break
  case 'bunx':
    runPackage('bunx', argv)
    break
  case 'clerk':
    clerk(argv)
    break
  case 'plugins':
    plugins(argv)
    break
  case 'skills':
    skills(argv)
    break
  default:
    npm(argv, tool)
}
