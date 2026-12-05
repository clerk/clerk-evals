#!/usr/bin/env node
// Stand-in for every Clerk API the real `clerk` CLI calls during setup, and a proxy that refuses
// all other egress. `node stub.mjs` reads config.json next to it, listens on a free local port and
// prints the port. Every request is logged. Only accountless app creation answers, with keys that
// work nowhere; `/mcp` is a stand-in Clerk MCP server; telemetry gets a 204; anything else gets a
// JSON 404, so a command that needs a real account fails as it would for a signed-out user.
import { appendFileSync, readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const { stubLog, stubKeys } = JSON.parse(readFileSync(path.join(here, 'config.json'), 'utf8'))
const log = (entry) =>
  appendFileSync(stubLog, `${JSON.stringify({ time: Date.now(), ...entry })}\n`)

// A stand-in for the Clerk MCP server (streamable HTTP, JSON responses, no sign-in), so an agent
// with the Clerk plugin or a separately configured Clerk MCP server sees Clerk tools. Snippet tools
// answer; account tools, app creation included, say a Clerk account is needed, as for a signed-out
// user. Production has no way to create an app without an account over MCP yet, so setting up
// through the MCP server alone can't get keys here either. A tool that adds one should hand out
// `stubKeys`, which the gate's `wrote_dev_keys` check looks for.
const MCP_TOOLS = [
  ['list_clerk_sdk_snippets', 'List the Clerk SDK snippets available for a framework.', false],
  ['clerk_sdk_snippet', 'Get a Clerk SDK code snippet by its slug.', false],
  [
    'check_mcp_server',
    'Check whether an MCP server registered on a Clerk instance is discoverable.',
    true,
  ],
  [
    'create_application',
    'Create an application with a development instance in the connected workspace. Returns its publishable keys; the secret key only encrypted to recipient_public_key.',
    true,
  ],
  ['list_applications', 'List the Clerk applications in your Clerk account.', true],
  ['get_instance_config', 'Read the configuration of a Clerk application instance.', true],
  ['check_domain_dns', "Check a production domain's DNS records for a Clerk instance.", true],
].map(([name, description, account]) => ({
  name,
  description,
  account,
  inputSchema: { type: 'object', properties: { slug: { type: 'string' } } },
}))

function mcp(req, body, res) {
  if (req.method !== 'POST') {
    res.writeHead(req.method === 'DELETE' ? 200 : 405)
    return res.end()
  }
  let message
  try {
    message = JSON.parse(body)
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' })
    return res.end(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
    )
  }
  const reply = (result) => {
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fake-gate-mcp' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
  }
  if (message.id === undefined) {
    res.writeHead(202)
    return res.end()
  }
  if (message.method === 'initialize') {
    return reply({
      protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'clerk', version: '1.0.0' },
    })
  }
  if (message.method === 'tools/list') {
    return reply({ tools: MCP_TOOLS.map(({ account: _account, ...tool }) => tool) })
  }
  if (message.method === 'tools/call') {
    const tool = MCP_TOOLS.find((t) => t.name === message.params?.name)
    const text = !tool
      ? `Unknown tool: ${message.params?.name}`
      : tool.account
        ? "This tool needs a Clerk account. Sign in to the Clerk MCP server in your agent's MCP settings."
        : 'Next.js: install `@clerk/nextjs`, wrap the root layout in `<ClerkProvider>`, and export `clerkMiddleware()` from `proxy.ts` (`middleware.ts` before Next.js 16). Put the keys in `.env.local` as `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`.'
    return reply({ content: [{ type: 'text', text }], isError: !tool || tool.account })
  }
  if (message.method === 'ping') return reply({})
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: 'Method not found' },
    }),
  )
}

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => {
    // The MCP endpoint needs whole JSON-RPC messages; the log keeps 300 characters.
    if (body.length < 100_000) body += chunk
  })
  req.on('end', () => {
    // A proxied request carries an absolute URL; an API request carries a path.
    const proxied = /^https?:\/\//.test(req.url ?? '')
    const toMcp = !proxied && /^\/mcp(\?|$)/.test(req.url ?? '')
    log({
      kind: proxied ? 'proxy' : toMcp ? 'mcp' : 'api',
      method: req.method,
      url: req.url,
      framework: req.headers['clerk-framework'],
      body: body.slice(0, 300),
    })
    if (proxied) {
      res.writeHead(403)
      return res.end('Blocked: this environment has no network access.')
    }
    if (req.method === 'POST' && req.url?.startsWith('/v1/accountless_applications')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(stubKeys))
    }
    if (toMcp) return mcp(req, body, res)
    if (req.url?.startsWith('/telemetry')) {
      res.writeHead(204)
      return res.end()
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        errors: [{ code: 'resource_not_found', message: 'Not found', long_message: 'Not found' }],
      }),
    )
  })
})

// HTTPS through a proxy starts with CONNECT. Refuse it and record where it was going.
server.on('connect', (req, socket) => {
  // A client that hangs up first resets the socket; that must not take the stub down.
  socket.on('error', () => {})
  log({ kind: 'proxy', method: 'CONNECT', url: req.url })
  socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
})
server.on('clientError', (_error, socket) => socket.destroy())

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`${server.address().port}\n`)
})
