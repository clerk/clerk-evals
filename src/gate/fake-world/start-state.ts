import { cp, mkdir, readdir, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgentType } from '@/src/interfaces/agent'

/**
 * What the agent has before the session starts:
 * - `none`: no Clerk plugin and no Clerk MCP server.
 * - `plugin`: the Clerk plugin from clerk/skills, installed and enabled in this agent, with its
 *   skills and its MCP server (the stub's).
 * - `mcp-only`: no plugin, but a Clerk MCP server (the stub's) the user added on its own.
 */
export const START_STATES = ['none', 'plugin', 'mcp-only'] as const
export type StartState = (typeof START_STATES)[number]

export function parseStartStates(value: string): StartState[] {
  const states = value.split(',').filter(Boolean)
  for (const state of states) {
    if (!(START_STATES as readonly string[]).includes(state)) {
      throw new Error(`Unknown start state "${state}": use ${START_STATES.join(', ')}`)
    }
  }
  return states as StartState[]
}

/** Claude Code's ID for the plugin a `clerk/skills` marketplace install records. */
export const CLAUDE_PLUGIN_ID = 'clerk@clerk-skills'
/** Codex's ID for the plugin from the `clerk` marketplace in clerk/skills. */
export const CODEX_PLUGIN_ID = 'clerk@clerk'

/** The skills `clerk init` installs for a Next.js app, plus the router skill. */
const PLUGIN_SKILLS: Record<string, string> = {
  clerk: 'Clerk authentication router. Routes Clerk tasks to the specific Clerk skill.',
  'clerk-cli': 'Operate the Clerk CLI for Clerk management tasks.',
  'clerk-custom-ui': 'Custom Clerk sign-in and sign-up flows and component appearance.',
  'clerk-backend-api': 'Explore and call the Clerk Backend API.',
  'clerk-orgs': 'Clerk Organizations for B2B apps.',
  'clerk-testing': 'End-to-end testing for Clerk apps.',
  'clerk-webhooks': 'Clerk webhooks for real-time events and data syncing.',
  'clerk-nextjs-patterns': 'Advanced Next.js patterns with Clerk.',
}

const FRONTMATTER = /^---\n[\s\S]*?\n---\n/

/**
 * Writes the Clerk plugin as clerk/skills ships it, for both agents: its manifests, an `.mcp.json`
 * pointing at the stub, the skill under test as `clerk-setup`, and one-line stand-ins for the
 * other skills `init` would install. Nothing in it points at a real Clerk host.
 */
export async function writeClerkPlugin(dir: string, mcpUrl: string, setupSkill: string) {
  const manifest = {
    name: 'clerk',
    version: '1.0.0',
    description:
      'Add authentication and user management with Clerk. Skills for setup, framework patterns, organizations, billing, webhooks, and testing, plus the Clerk MCP server.',
    repository: 'https://github.com/clerk/skills',
    license: 'MIT',
  }
  const files: Record<string, string> = {
    '.claude-plugin/plugin.json': JSON.stringify(manifest, null, 2),
    '.claude-plugin/marketplace.json': JSON.stringify(
      {
        name: 'clerk-skills',
        owner: { name: 'Clerk' },
        plugins: [{ name: 'clerk', source: './', description: manifest.description }],
      },
      null,
      2,
    ),
    '.codex-plugin/plugin.json': JSON.stringify(
      { ...manifest, skills: './skills/', mcpServers: './.mcp.json' },
      null,
      2,
    ),
    '.agents/plugins/marketplace.json': JSON.stringify(
      {
        name: 'clerk',
        interface: { displayName: 'Clerk' },
        plugins: [
          {
            name: 'clerk',
            source: { source: 'local', path: './' },
            policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
            category: 'Coding',
          },
        ],
      },
      null,
      2,
    ),
    '.mcp.json': JSON.stringify({ mcpServers: { clerk: { type: 'http', url: mcpUrl } } }, null, 2),
    'skills/clerk-setup/SKILL.md': FRONTMATTER.test(setupSkill)
      ? setupSkill
      : `---\nname: clerk-setup\ndescription: Add Clerk authentication to any project.\n---\n\n${setupSkill}`,
  }
  for (const [name, description] of Object.entries(PLUGIN_SKILLS)) {
    files[`skills/${name}/SKILL.md`] =
      `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${description}\n`
  }
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await writeFile(path.join(dir, file), content)
  }
}

/** Sets the times of `target` and everything under it, so the files look written back then. */
async function backdate(target: string, time: Date): Promise<void> {
  const entries = await readdir(target, { withFileTypes: true }).catch(() => undefined)
  for (const entry of entries ?? []) await backdate(path.join(target, entry.name), time)
  await utimes(target, time, time).catch(() => {})
}

async function write(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}

/**
 * Writes the start state into the agent's temp HOME, the way the agent's own install commands
 * would have before this session. `pluginDir` holds the plugin from `writeClerkPlugin`.
 */
export async function prepareAgentHome(input: {
  agent: AgentType
  start: StartState
  home: string
  mcpUrl: string
  pluginDir: string
}): Promise<void> {
  if (input.start === 'none') return
  // A minute ago, so `clerk init` sees the plugin, and the settings that enable it, as older
  // than the session. It reads file times against a session start rounded a second early.
  const time = new Date(Date.now() - 60_000)
  await seedHome(input, time.toISOString())
  for (const target of ['.claude', '.claude.json', '.codex']) {
    await backdate(path.join(input.home, target), time)
  }
  await backdate(input.pluginDir, time)
}

async function seedHome(
  input: Parameters<typeof prepareAgentHome>[0],
  installedAt: string,
): Promise<void> {
  const { agent, start, home, mcpUrl, pluginDir } = input
  if (agent === 'claude-code') {
    const claude = path.join(home, '.claude')
    if (start === 'mcp-only') {
      // `claude mcp add --transport http --scope user clerk <url>`
      await write(
        path.join(home, '.claude.json'),
        JSON.stringify({ mcpServers: { clerk: { type: 'http', url: mcpUrl } } }, null, 2),
      )
      await mkdir(claude, { recursive: true })
      return
    }
    // `claude plugin marketplace add` and `claude plugin install clerk@clerk-skills`, from a local
    // copy of the marketplace so the agent never fetches clerk/skills.
    const source = { source: 'directory', path: pluginDir }
    await write(
      path.join(claude, 'settings.json'),
      JSON.stringify(
        {
          extraKnownMarketplaces: { 'clerk-skills': { source } },
          enabledPlugins: { [CLAUDE_PLUGIN_ID]: true },
        },
        null,
        2,
      ),
    )
    await write(
      path.join(claude, 'plugins', 'known_marketplaces.json'),
      JSON.stringify(
        { 'clerk-skills': { source, installLocation: pluginDir, lastUpdated: installedAt } },
        null,
        2,
      ),
    )
    await write(
      path.join(claude, 'plugins', 'installed_plugins.json'),
      JSON.stringify(
        {
          version: 2,
          plugins: {
            [CLAUDE_PLUGIN_ID]: [
              {
                scope: 'user',
                installPath: pluginDir,
                version: '1.0.0',
                installedAt,
                lastUpdated: installedAt,
              },
            ],
          },
        },
        null,
        2,
      ),
    )
    return
  }
  const codex = path.join(home, '.codex')
  if (start === 'mcp-only') {
    // `codex mcp add clerk --url <url>`
    await write(path.join(codex, 'config.toml'), `[mcp_servers.clerk]\nurl = "${mcpUrl}"\n`)
    return
  }
  // `codex plugin marketplace add` and `codex plugin add clerk@clerk`, from the local copy.
  await write(
    path.join(codex, 'config.toml'),
    `[marketplaces.clerk]\nsource_type = "local"\nsource = "${pluginDir}"\n\n[plugins."${CODEX_PLUGIN_ID}"]\nenabled = true\n`,
  )
  const cache = path.join(codex, 'plugins', 'cache', 'clerk', 'clerk', '1.0.0')
  await mkdir(path.dirname(cache), { recursive: true })
  await cp(pluginDir, cache, { recursive: true })
}
