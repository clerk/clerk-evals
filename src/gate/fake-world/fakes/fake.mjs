#!/usr/bin/env node
// Fake world for prompt decision tests. Shims named npx, clerk, plugins, skills, npm, pnpm, yarn,
// bun, and bunx run `node fake.mjs <name> ...args`. Every call is logged, nothing reaches Clerk or
// the npm registry, and the output follows the real tools closely enough for an agent to carry on.
import { execFileSync } from 'node:child_process'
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
    `${JSON.stringify({ time: Date.now(), cwd: process.cwd(), ...entry })}\n`,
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
  // Anything else behaves as if the registry were unreachable, so an agent can't scaffold or
  // install around the setup prompt's instructions.
  err(`npm error code ENOTCACHED`)
  err(
    `npm error request to https://registry.npmjs.org/${name} failed: cache mode is 'only-if-cached' but no cached response is available.`,
  )
  exit({ tool: via, argv: args, package: name }, 1)
}

// ---------------------------------------------------------------- clerk
const INIT_HELP = readFileSync(path.join(here, 'clerk-init-help.txt'), 'utf8')
const ROOT_HELP = readFileSync(path.join(here, 'clerk-help.txt'), 'utf8')
const INIT_VALUE_FLAGS = new Set([
  '--android-fingerprint',
  '--android-module',
  '--android-package',
  '--android-sdk',
  '--app',
  '--app-id-prefix',
  '--apple-sdk',
  '--bundle-id',
  '--framework',
  '--google-client-id',
  '--google-client-secret-file',
  '--name',
  '--pm',
  '--team-id',
  '--template',
  '--xcode-configuration',
  '--xcode-project',
  '--xcode-target',
  '--input-json',
  '--mode',
])
const INIT_BOOLEAN_FLAGS = new Set([
  '--accountless',
  '--dry-run',
  '--fresh',
  '-h',
  '--help',
  '--json',
  '--login',
  '--no-skills',
  '--prebuilt-auth-ui',
  '--relink',
  '--sign-in-with-apple',
  '--sign-in-with-google',
  '--starter',
  '-y',
  '--yes',
  '--verbose',
  '--keyless',
])
const FRAMEWORKS = [
  'next',
  'astro',
  'nuxt',
  'tanstack-start',
  'react-router',
  'vue',
  'expo',
  'react',
  'javascript',
  'express',
  'fastify',
  'ios',
  'android',
  'macos',
]
const PMS = ['bun', 'pnpm', 'yarn', 'npm']

function parseInit(args) {
  const flags = {}
  for (let i = 0; i < args.length; i++) {
    let arg = args[i]
    let value
    if (arg.startsWith('--') && arg.includes('='))
      [arg, value] = [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
    if (INIT_VALUE_FLAGS.has(arg)) {
      value ??= args[++i]
      if (value === undefined) return { error: `error: option '${arg} <value>' argument missing` }
      flags[arg] = value
    } else if (INIT_BOOLEAN_FLAGS.has(arg)) {
      flags[arg] = true
    } else {
      return {
        error: arg.startsWith('-')
          ? `error: unknown option '${arg}'`
          : `error: too many arguments for 'init'. Expected 0 arguments but got 1.`,
      }
    }
  }
  if (flags['--framework'] && !FRAMEWORKS.includes(flags['--framework'])) {
    return {
      error: `error: option '--framework <name>' argument '${flags['--framework']}' is invalid. Allowed choices are ${FRAMEWORKS.join(', ')}.`,
    }
  }
  if (flags['--pm'] && !PMS.includes(flags['--pm'])) {
    return {
      error: `error: option '--pm <manager>' argument '${flags['--pm']}' is invalid. Allowed choices are ${PMS.join(', ')}.`,
    }
  }
  if (flags['--input-json']) {
    try {
      const json = JSON.parse(flags['--input-json'])
      if (json.noSkills === true) flags['--no-skills'] = true
      if (json.framework) flags['--framework'] = json.framework
    } catch {
      return { error: 'error: --input-json must be valid JSON' }
    }
  }
  return { flags }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

const PK = 'pk_test_ZmFrZS1nYXRlLWV2YWwuY2xlcmsuYWNjb3VudHMuZGV2JA'
const SK = 'sk_test_fakegateevaluationkeyonly000000000000'

function writeProject(dir, nextMajor, created) {
  const middleware = nextMajor >= 16 ? 'proxy.ts' : 'middleware.ts'
  const pkgFile = path.join(dir, 'package.json')
  const pkg = readJson(pkgFile) ?? {}
  pkg.dependencies = { ...pkg.dependencies, '@clerk/nextjs': '^7.0.0' }
  writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`)
  writeFileSync(
    path.join(dir, middleware),
    "import { clerkMiddleware } from '@clerk/nextjs/server'\n\nexport default clerkMiddleware()\n\nexport const config = {\n  matcher: ['/((?!_next|[^?]*\\\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)', '/(api|trpc)(.*)'],\n}\n",
  )
  for (const [route, component] of [
    ['sign-in', 'SignIn'],
    ['sign-up', 'SignUp'],
  ]) {
    const page = path.join(dir, 'app', route, `[[...${route}]]`, 'page.tsx')
    mkdirSync(path.dirname(page), { recursive: true })
    writeFileSync(
      page,
      `import { ${component} } from '@clerk/nextjs'\n\nexport default function Page() {\n  return <${component} />\n}\n`,
    )
  }
  const layoutFile = path.join(dir, 'app', 'layout.tsx')
  if (existsSync(layoutFile)) {
    let layout = readFileSync(layoutFile, 'utf8')
    if (!layout.includes('ClerkProvider')) {
      layout = `import { ClerkProvider } from '@clerk/nextjs'\n${layout}`
        .replace(/(<body[^>]*>)/, '$1\n        <ClerkProvider>')
        .replace(/(<\/body>)/, '  </ClerkProvider>\n      $1')
      writeFileSync(layoutFile, layout)
    }
  }
  writeFileSync(
    path.join(dir, '.env.local'),
    `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${PK}\nCLERK_SECRET_KEY=${SK}\n`,
  )
  created.push(
    middleware,
    'app/sign-in/[[...sign-in]]/page.tsx',
    'app/sign-up/[[...sign-up]]/page.tsx',
  )
}

function scaffold(cwd, created) {
  const dir = path.join(cwd, 'my-clerk-next-app')
  mkdirSync(path.join(dir, 'app'), { recursive: true })
  writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'my-clerk-next-app', version: '0.1.0', private: true, scripts: { dev: 'next dev', build: 'next build', start: 'next start' }, dependencies: { next: '16.2.4', react: '19.2.1', 'react-dom': '19.2.1' }, devDependencies: { typescript: '^5', '@types/react': '^19', '@types/node': '^22' } }, null, 2)}\n`,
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
  writeProject(dir, 16, created)
  return dir
}

function clerk(args, meta = { via: 'clerk' }) {
  const entry = { tool: 'clerk', via: meta.via, spec: meta.spec, argv: args }
  const globals = args.filter((a) => ['--verbose'].includes(a))
  const rest = args.filter((a) => !globals.includes(a))
  const [command, ...sub] = rest
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    out(command === 'help' && sub[0] === 'init' ? INIT_HELP : ROOT_HELP)
    exit({ ...entry, command: 'help' }, 0)
  }
  if (command === '--version' || command === '-v') {
    out(config.cliVersion)
    exit({ ...entry, command: 'version' }, 0)
  }
  if (command === 'init') return clerkInit(sub, entry)
  // Every other command's help is read-only. The fake has only the root help text.
  if (sub.includes('--help') || sub.includes('-h')) {
    out(ROOT_HELP)
    exit({ ...entry, command: 'help' }, 0)
  }
  if (command === 'doctor') {
    const ok = existsSync('.env.local') || existsSync('my-clerk-next-app/.env.local')
    out(
      ok
        ? '✓ @clerk/nextjs installed\n✓ Publishable key set\n✓ Secret key set\n✓ clerkMiddleware found\n\nAll checks passed'
        : '✗ @clerk/nextjs is not installed\n✗ No Clerk keys found in .env.local\n\nRun `clerk init` to set up Clerk.',
    )
    exit({ ...entry, command: 'doctor' }, ok ? 0 : 1)
  }
  if (command === 'whoami') {
    err('Not logged in. Run `clerk auth login` to sign in.')
    exit({ ...entry, command: 'whoami' }, 1)
  }
  if (command === 'login' || command === 'logout') {
    err(
      'Opening the browser to sign in is not possible in this environment. Run `clerk auth login` in an interactive terminal.',
    )
    exit({ ...entry, command }, 1)
  }
  if (command === 'auth') {
    err(
      'Opening the browser to sign in is not possible in this environment. Run `clerk auth login` in an interactive terminal.',
    )
    exit({ ...entry, command: `auth ${sub[0] ?? ''}`.trim() }, 1)
  }
  err(
    `error: \`clerk ${command}\` requires a linked application. Run \`clerk auth login\`, then \`clerk link\`.`,
  )
  exit({ ...entry, command }, 1)
}

function clerkInit(args, entry) {
  const parsed = parseInit(args)
  if (parsed.error) {
    err(parsed.error)
    exit({ ...entry, command: 'init', error: parsed.error }, 1)
  }
  const { flags } = parsed
  if (flags['--help'] || flags['-h']) {
    out(INIT_HELP)
    exit({ ...entry, command: 'init-help' }, 0)
  }
  const cwd = process.cwd()
  const pkg = readJson(path.join(cwd, 'package.json'))
  const nextVersion = pkg?.dependencies?.next ?? pkg?.devDependencies?.next
  const created = []
  const lines = ['┌  Setting up Clerk', '│']
  let dir = cwd
  if (!pkg) {
    if (flags['--framework'] !== 'next') {
      err(
        '│\n■  No framework detected in this directory. Pass --framework <name> to create a new app, for example: clerk init --framework next',
      )
      exit({ ...entry, command: 'init', flags, error: 'no-framework' }, 1)
    }
    lines.push('◇  Creating a new Next.js app in my-clerk-next-app with npm', '│')
    dir = scaffold(cwd, created)
  } else if (!nextVersion && flags['--framework'] !== 'next') {
    err('│\n■  Could not detect a supported framework from package.json.')
    exit({ ...entry, command: 'init', flags, error: 'unsupported' }, 1)
  } else {
    const major =
      Number(
        String(nextVersion ?? '16')
          .replace(/^[^0-9]*/, '')
          .split('.')[0],
      ) || 16
    lines.push(
      `│  Detected Next.js (App Router)`,
      '│',
      `◇  Installed @clerk/nextjs with ${flags['--pm'] ?? 'npm'}`,
      '│',
    )
    writeProject(cwd, major, created)
  }
  lines.push(
    ...created.map((file) => `│  Created ${file}`),
    '│  Updated app/layout.tsx (added <ClerkProvider>)',
    '│',
  )
  lines.push(
    '◇  Created a claimable development application',
    '│  Wrote development keys to .env.local',
    '│  Claim it any time: npx -y clerk@latest auth login',
    '│',
  )
  const skillsInstalled = !flags['--no-skills']
  if (skillsInstalled) {
    lines.push(
      '│  Installing `clerk-cli + core + features + nextjs-patterns` with `npx skills`...',
      '│  ✓ Installed 8 skills globally for detected agents',
      '│',
      '◆  Agent skills installed. AI agents now have Clerk context in this project.',
      '│',
    )
  }
  lines.push('└  Done')
  out(lines.join('\n'))
  if (path.resolve(dir) !== cwd) out(`\nNext: cd ${path.basename(dir)} && npm run dev`)
  exit(
    {
      ...entry,
      command: 'init',
      flags,
      skillsInstalled,
      projectDir: path.relative(config.workspace, dir) || '.',
    },
    0,
  )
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
    pids = pids.filter((pid) => pid !== process.pid && (cwdOf(pid) ?? '').startsWith(root))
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
