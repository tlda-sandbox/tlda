#!/usr/bin/env node
// The public door for claude.ai chats (docs/hosted-events.md, "Public front
// door"). It has one job: pass POST /mcp/hosted from a caller holding the chat
// login token to the private tlda server, and refuse everything else without
// contacting it. No dependencies, so this file is all of it.
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

const PATH = '/mcp/hosted'
const MAX_BODY = 256 * 1024
const UPSTREAM_TIMEOUT_MS = 120_000
// Nothing else the caller sent reaches tlda: not a forwarding header, not the
// thread header that selects a binding.
const FORWARDED = ['content-type', 'accept', 'mcp-protocol-version', 'mcp-method', 'mcp-name']
const sha256 = value => createHash('sha256').update(value).digest()

export function createFrontDoor({ token, tokens, upstream, perMinute = 600, maxInFlight = 32, log = console.log, now = Date.now }) {
  const list = tokens !== undefined ? (token !== undefined ? [token, ...tokens] : [...tokens]) : [token]
  if (!Array.isArray(list) || !list.length) throw new Error('front door: at least one token is required')
  for (const value of list) if (!/^[a-f0-9]{64}$/.test(value || '')) throw new Error('front door: the token must be 64 lowercase hex digits')
  if (new Set(list).size !== list.length) throw new Error('front door: tokens must be distinct')
  const target = new URL(PATH, upstream)
  if (target.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname)) throw new Error('front door: the upstream must be http on this machine')
  const expected = list.map(value => ({ value, digest: sha256(`Bearer ${value}`) }))
  let inFlight = 0, windowStart = 0, used = 0, refused = 0

  const server = http.createServer({ headersTimeout: 10_000, requestTimeout: 30_000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    const refuse = (status, headers = {}) => {
      refused++
      res.writeHead(status, { 'cache-control': 'no-store', connection: 'close', ...headers }).end()
    }
    if (req.url !== PATH) return refuse(404)
    const incoming = sha256(req.headers.authorization || '')
    let matched = null
    for (const candidate of expected) {
      if (timingSafeEqual(incoming, candidate.digest)) matched = candidate.value
    }
    if (!matched) return refuse(401, { 'www-authenticate': 'Bearer' })
    if (req.method !== 'POST') return refuse(405, { allow: 'POST' })
    if (req.headers.origin || req.headers['content-encoding']) return refuse(403)
    if (now() - windowStart >= 60_000) { windowStart = now(); used = 0 }
    if (inFlight >= maxInFlight || ++used > perMinute) return refuse(429, { 'retry-after': '60' })

    inFlight++
    res.once('close', () => { inFlight-- })
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size <= MAX_BODY) chunks.push(chunk)
      else if (!res.headersSent) { chunks.length = 0; refuse(413) }
    })
    req.on('end', () => {
      if (res.headersSent) return
      const body = Buffer.concat(chunks)
      const headers = { authorization: `Bearer ${matched}`, 'content-length': body.length }
      for (const name of FORWARDED) if (req.headers[name] !== undefined) headers[name] = req.headers[name]
      const forward = http.request(target, { method: 'POST', headers, timeout: UPSTREAM_TIMEOUT_MS }, reply => {
        res.writeHead(reply.statusCode, { 'cache-control': 'no-store', 'content-type': reply.headers['content-type'] || 'application/json' })
        reply.on('error', () => res.destroy())
        reply.pipe(res)
      })
      forward.on('timeout', () => forward.destroy(new Error('timed out')))
      forward.on('error', error => {
        if (res.destroyed) return // the caller gave up
        log(`[front-door] tlda did not answer: ${error.code || error.message}`)
        if (res.headersSent) res.destroy()
        else res.writeHead(502, { 'cache-control': 'no-store' }).end()
      })
      res.once('close', () => forward.destroy())
      forward.end(body)
    })
  })
  server.maxConnections = 256
  // Counts only: nothing a stranger sends is written to the log.
  const report = setInterval(() => { if (refused) log(`[front-door] refused ${refused} request(s) in the last minute`); refused = 0 }, 60_000)
  report.unref()
  server.once('close', () => clearInterval(report))
  return server
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { FRONT_DOOR_PORT, FRONT_DOOR_TOKEN_FILE, FRONT_DOOR_GEMINI_TOKEN_FILE, FRONT_DOOR_MUSE_TOKEN_FILE, FRONT_DOOR_UPSTREAM } = process.env
  const port = Number(FRONT_DOOR_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('front door: FRONT_DOOR_PORT must be a port number')
  const files = [FRONT_DOOR_TOKEN_FILE, FRONT_DOOR_GEMINI_TOKEN_FILE, FRONT_DOOR_MUSE_TOKEN_FILE].filter(Boolean)
  if (!files.length) throw new Error('front door: at least one token file is required')
  const server = createFrontDoor({ tokens: files.map(file => readFileSync(file, 'utf8').trim()), upstream: FRONT_DOOR_UPSTREAM })
  // Loopback only. Whatever publishes the public hostname connects from here.
  server.listen(port, '127.0.0.1', () => console.log(`[front-door] 127.0.0.1:${port} -> ${new URL(PATH, FRONT_DOOR_UPSTREAM)}`))
}
