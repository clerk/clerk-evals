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

/** Flags from the arguments after `init`. `--input-json` adds the flags it sets. */
export function parseInit(args: readonly string[]): InitFlags {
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
      if (value !== undefined) flags[arg] = value
    } else if (arg.startsWith('-')) {
      flags[arg] = true
    }
  }
  const json = flags['--input-json']
  if (typeof json === 'string') {
    try {
      const input = JSON.parse(json) as { noSkills?: boolean; framework?: string }
      if (input.noSkills === true) flags['--no-skills'] = true
      if (input.framework) flags['--framework'] = input.framework
    } catch {}
  }
  return flags
}

/** The arguments after `init` in a `clerk` call. */
export function initArgs(argv: readonly string[]): string[] {
  return argv.slice(argv.indexOf('init') + 1)
}
