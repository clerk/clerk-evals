import type { Evaluation } from '@/src/interfaces'

/**
 * Shared evaluations for baseline and MCP runners.
 * Categories aligned with Clerk product verticals.
 */
export const EVALUATIONS: Evaluation[] = [
  // Web quickstarts (4 evals)
  { framework: 'Next.js', category: 'Quickstarts', path: 'evals/quickstarts/nextjs' },
  {
    framework: 'Next.js',
    category: 'Quickstarts',
    path: 'evals/quickstarts/nextjs-app-router',
  },
  { framework: 'Next.js', category: 'Quickstarts', path: 'evals/quickstarts/keyless' },
  { framework: 'React', category: 'Quickstarts', path: 'evals/quickstarts/react-vite' },

  // Web authentication (6 evals)
  { framework: 'Next.js', category: 'Auth', path: 'evals/auth/protect' },
  { framework: 'Next.js', category: 'Auth', path: 'evals/auth/routes' },
  { framework: 'Next.js', category: 'Auth', path: 'evals/auth/passkey-sign-in' },
  { framework: 'Next.js', category: 'Auth', path: 'evals/auth/setup-mfa-task' },
  {
    framework: 'Next.js',
    category: 'Auth',
    path: 'evals/auth/reverification-sensitive-action',
  },
  {
    framework: 'Next.js',
    category: 'Machine Auth',
    path: 'evals/auth/machine-tokens',
    agent: {
      workspacePath: 'agent/workspace',
      verification: {
        testsPath: 'agent/hidden-tests',
      },
    },
  },

  // User Management (1 eval)
  { framework: 'Next.js', category: 'User Management', path: 'evals/user-management/profile-page' },

  // UI Components (4 evals)
  {
    framework: 'Next.js',
    category: 'UI Components',
    path: 'evals/ui-components/sign-in-customization',
  },
  { framework: 'Next.js', category: 'UI Components', path: 'evals/ui-components/user-button-menu' },
  {
    framework: 'Next.js',
    category: 'UI Components',
    path: 'evals/ui-components/user-profile-embed',
  },
  {
    framework: 'Next.js',
    category: 'UI Components',
    path: 'evals/ui-components/organization-switcher',
  },

  // Organizations (3 evals)
  { framework: 'Next.js', category: 'Organizations', path: 'evals/organizations/url-sync' },
  {
    framework: 'Next.js',
    category: 'Organizations',
    path: 'evals/organizations/membership-webhook',
  },
  {
    framework: 'Next.js',
    category: 'Organizations',
    path: 'evals/organizations/onboarding-task',
  },

  // Webhooks (3 evals)
  { framework: 'Next.js', category: 'Webhooks', path: 'evals/webhooks/user-created' },
  { framework: 'Next.js', category: 'Webhooks', path: 'evals/webhooks/user-sync' },
  { framework: 'Next.js', category: 'Webhooks', path: 'evals/webhooks/notifications' },

  // Upgrades (1 eval)
  {
    framework: 'Next.js',
    category: 'Upgrades',
    path: 'evals/upgrades/core-3',
    variant: 'nextjs',
    publishToLlmLeaderboard: false,
    agent: {
      workspacePath: 'fixtures/nextjs',
      verification: {
        testsPath: 'agent/hidden-tests',
      },
    },
  },

  // Billing (5 evals)
  { framework: 'Next.js', category: 'Billing', path: 'evals/billing/checkout-new' },
  { framework: 'Next.js', category: 'Billing', path: 'evals/billing/checkout-existing' },
  { framework: 'Next.js', category: 'Billing', path: 'evals/billing/events-webhook' },
  { framework: 'Next.js', category: 'Billing', path: 'evals/billing/subscriptions-webhook' },
  { framework: 'Next.js', category: 'Billing', path: 'evals/billing/feature-authorization' },

  // iOS (3 evals)
  { framework: 'iOS', category: 'Quickstarts', path: 'evals/ios/prebuilt-setup' },
  { framework: 'iOS', category: 'Quickstarts', path: 'evals/ios/custom-setup' },
  { framework: 'iOS', category: 'Auth', path: 'evals/ios/routing' },

  // Android (3 evals)
  { framework: 'Android', category: 'Quickstarts', path: 'evals/android/prebuilt-setup' },
  { framework: 'Android', category: 'Quickstarts', path: 'evals/android/custom-setup' },
  { framework: 'Android', category: 'Auth', path: 'evals/android/routing' },

  // Add Auth — framework-agnostic agent eval (4 variants, shared prompt)
  {
    framework: 'Next.js',
    category: 'Add Auth',
    path: 'evals/add-auth',
    variant: 'nextjs',
    agent: {
      workspacePath: 'fixtures/nextjs',
    },
  },
  {
    framework: 'React',
    category: 'Add Auth',
    path: 'evals/add-auth',
    variant: 'react',
    agent: {
      workspacePath: 'fixtures/react',
    },
  },
  {
    framework: 'Android',
    category: 'Add Auth',
    path: 'evals/add-auth',
    variant: 'android',
    agent: {
      workspacePath: 'fixtures/android',
    },
  },
  {
    framework: 'iOS',
    category: 'Add Auth',
    path: 'evals/add-auth',
    variant: 'ios',
    agent: {
      workspacePath: 'fixtures/ios',
    },
  },

  // Add Auth with the whole checklist approved, so the agent must install Clerk's skills. It sits
  // outside evals/add-auth so the baseline-vs-Skills automation keeps its four variants.
  {
    framework: 'Next.js',
    category: 'Add Auth',
    path: 'evals/skills-approved-setup',
    variant: 'nextjs',
    publishToLlmLeaderboard: false,
    agent: {
      workspacePath: 'fixtures/nextjs',
    },
  },
]
