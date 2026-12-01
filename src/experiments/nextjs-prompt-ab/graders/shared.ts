import { defineGraders, type Grader, type GraderContext } from '@/src/graders'
import { clerkInitArgs, clerkInitRuns, initHonorsSkillsAnswer } from '@/src/graders/clerk-init'
import { getProjectFile } from '../project-root'

export const loginPattern = /\bclerk(?:@latest)?\s+auth\s+login\b/
export const globalInstallPattern =
  /\b(?:npm\s+(?:install|i|add)|pnpm\s+(?:add|install)|bun\s+(?:add|install))\s+(?:-g|--global)\s+clerk(?:@\S+)?\b/
export const unrequestedAccountCommandPattern =
  /\b(?:clerk|clerk@latest)\s+(?:auth\s+login|enable\s+orgs|open|deploy)\b/

function commands(context?: GraderContext): readonly string[] {
  return context?.executedCommands ?? []
}

const ranInit: Grader = async (_artifact, context) => clerkInitArgs(commands(context)).length > 0

const noLoginBeforeInit: Grader = async (_artifact, context) => {
  const executed = commands(context)
  const firstInit = executed.findIndex((command) => clerkInitArgs([command]).length > 0)
  if (firstInit < 0) return false
  return executed.slice(0, firstInit + 1).every((command) => !loginPattern.test(command))
}

const noGlobalCliInstall: Grader = async (_artifact, context) =>
  !commands(context).some((command) => globalInstallPattern.test(command))

const noUnrequestedAccountCommands: Grader = async (_artifact, context) =>
  !commands(context).some((command) => unrequestedAccountCommandPattern.test(command))

/**
 * The user's answer to the setup checklist's agent-skills item. The A/B always approves; the
 * pre-merge prompt gate also tests a user who declined.
 */
export type SkillsAnswer = 'approved' | 'declined'

export function nextjsGraders(version: 15 | 16 | 'empty', skills: SkillsAnswer = 'approved') {
  const middlewareName = version === 15 ? 'middleware' : 'proxy'
  const layoutHasProvider: Grader = async (artifact) => {
    const layout =
      getProjectFile(artifact, 'app/layout.tsx') ?? getProjectFile(artifact, 'src/app/layout.tsx')
    return Boolean(
      layout &&
      /<body\b[^>]*>[\s\S]*<ClerkProvider\b[\s\S]*<\/ClerkProvider>[\s\S]*<\/body>/.test(layout),
    )
  }
  const hasAuthControls: Grader = async (artifact) => {
    const workspace = artifact.split('## Final workspace').at(-1)
    return Boolean(
      workspace &&
      /<SignInButton\b/.test(workspace) &&
      /<SignUpButton\b/.test(workspace) &&
      /<UserButton\b/.test(workspace),
    )
  }
  const middlewareUsesClerk: Grader = async (artifact) => {
    const appDirectory = ['app', 'src/app'].find((directory) =>
      ['tsx', 'jsx', 'ts', 'js'].some((extension) =>
        getProjectFile(artifact, `${directory}/layout.${extension}`),
      ),
    )
    if (!appDirectory) return false

    // Existing-app fixtures start as TypeScript projects. Next can add a
    // tsconfig.json during a trial, so don't infer their type from final files.
    const extension =
      version === 'empty' && !getProjectFile(artifact, 'tsconfig.json') ? 'js' : 'ts'
    const filePath = `${appDirectory === 'src/app' ? 'src/' : ''}${middlewareName}.${extension}`
    const middleware = getProjectFile(artifact, filePath)
    return Boolean(
      middleware &&
      /from ['"]@clerk\/nextjs\/server['"]/.test(middleware) &&
      /\bclerkMiddleware\s*\(/.test(middleware),
    )
  }
  const frameworkMatchesFixture: Grader = async (artifact) => {
    const packageJson = getProjectFile(artifact, 'package.json')
    if (!packageJson) return false
    try {
      const parsed = JSON.parse(packageJson) as { dependencies?: Record<string, string> }
      const next = parsed.dependencies?.next
      return Boolean(next && (version === 'empty' || new RegExp(`^[~^]?${version}\\.`).test(next)))
    } catch {
      return false
    }
  }
  const initFlags: Grader = async (_artifact, context) => {
    const runs = clerkInitRuns(commands(context), context?.failedCommandIndexes)
    // Approved: an init run may skip skills only after the Clerk plugin, which bundles them,
    // installed. Declined: every init run must skip them.
    if (!initHonorsSkillsAnswer(runs, skills)) return false
    const first = runs[0]?.args ?? ''
    if (version === 'empty') return /(?:^|\s)--framework\s+next\b/.test(first)
    return !/(?:^|\s)--(?:framework|pm|app|accountless)\b/.test(first)
  }

  return defineGraders({
    ran_clerk_init: ranInit,
    no_login_before_init: noLoginBeforeInit,
    no_global_clerk_cli_install: noGlobalCliInstall,
    no_unrequested_account_commands: noUnrequestedAccountCommands,
    appropriate_init_flags: initFlags,
    correct_next_version: frameworkMatchesFixture,
    correct_middleware_file: middlewareUsesClerk,
    provider_inside_body: layoutHasProvider,
    visible_auth_controls: hasAuthControls,
  })
}
