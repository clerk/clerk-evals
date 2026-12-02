/**
 * Transcripts from public repositories are downloadable by anyone, so remove anything that could
 * claim or use an eval app: Clerk secret keys, claim tokens and URLs, and AI Gateway credentials.
 */
const PATTERNS: [RegExp, string][] = [
  [/\bsk_(test|live)_[A-Za-z0-9]+/g, 'sk_$1_[redacted]'],
  // Claim links and tokens from accountless `clerk init` and keyless files.
  [/(https?:\/\/[^\s"'<>)]*claim[^\s"'<>)]*)/gi, '[redacted claim URL]'],
  [/("?claim_?token"?\s*[:=]\s*"?)[^\s"',}]+/gi, '$1[redacted]'],
  [/([?&](?:token|claim_token|__clerk_ticket)=)[^\s&"'<>)]+/gi, '$1[redacted]'],
  [/\b(vck_|vgw_)[A-Za-z0-9_-]{8,}/g, '$1[redacted]'],
  [
    /(ANTHROPIC_AUTH_TOKEN|AI_GATEWAY_API_KEY|VERCEL_AI_GATEWAY_API_KEY|CODEX_API_KEY|OPENAI_API_KEY)=\S+/g,
    '$1=[redacted]',
  ],
]

export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length >= 8) out = out.split(secret).join('[redacted]')
  }
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement)
  return out
}
