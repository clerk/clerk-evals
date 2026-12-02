#!/usr/bin/env node
// Stand-in for every Clerk API the real `clerk` CLI calls during setup, and a proxy that refuses
// all other egress. `node stub.mjs` reads config.json next to it, listens on a free local port and
// prints the port. Every request is logged. Only accountless app creation answers, with keys that work nowhere; telemetry gets a
// 204; anything else gets a JSON 404, so a command that needs a real account fails as it would
// for a signed-out user.
import { appendFileSync, readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const { stubLog, stubKeys } = JSON.parse(readFileSync(path.join(here, 'config.json'), 'utf8'))
const log = (entry) =>
  appendFileSync(stubLog, `${JSON.stringify({ time: Date.now(), ...entry })}\n`)

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => {
    if (body.length < 300) body += chunk
  })
  req.on('end', () => {
    // A proxied request carries an absolute URL; an API request carries a path.
    const proxied = /^https?:\/\//.test(req.url ?? '')
    log({
      kind: proxied ? 'proxy' : 'api',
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
