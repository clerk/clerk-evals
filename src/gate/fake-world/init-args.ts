/**
 * Reads the flags of a `clerk init` call the real CLI accepted. The CLI does its own validation,
 * so this only needs to know which flags take a value.
 */
const VALUE_FLAGS = new Set([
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

export type InitFlags = Record<string, string | true>

/** `noSkills`, `no_skills` and `no-skills` all become `--no-skills`, as the CLI reads them. */
function jsonFlag(key: string): string {
  return `--${key.replace(/_/g, '-').replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`
}

function expandJson(flags: InitFlags, json: string): void {
  try {
    for (const [key, value] of Object.entries(JSON.parse(json) as Record<string, unknown>)) {
      if (value === true) flags[jsonFlag(key)] = true
      else if (typeof value === 'string') flags[jsonFlag(key)] = value
    }
  } catch {}
}

/**
 * The flags of a `clerk init` call. `--input-json` adds the options it sets: inline, or the JSON
 * the wrapper read when it named a file or stdin.
 */
export function parseInit(call: { argv: readonly string[]; inputJson?: string }): InitFlags {
  const args = call.argv.slice(call.argv.indexOf('init') + 1)
  const flags: InitFlags = {}
  for (let i = 0; i < args.length; i++) {
    let arg = args[i]!
    let value: string | undefined
    if (arg.startsWith('--') && arg.includes('=')) {
      value = arg.slice(arg.indexOf('=') + 1)
      arg = arg.slice(0, arg.indexOf('='))
    }
    if (VALUE_FLAGS.has(arg)) {
      value ??= args[++i]
      if (value === undefined) continue
      flags[arg] = value
      // The CLI expands the JSON in place, so a later flag overrides it.
      if (arg === '--input-json') expandJson(flags, call.inputJson ?? value)
    } else if (arg.startsWith('-')) {
      flags[arg] = true
    }
  }
  return flags
}
