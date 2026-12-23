// The bridge as a real stdio subprocess against this checkout's unified server:
// initialize-based MCP client → bridge → /mcp/hosted → canonical fleet chat.
// No hosted platform, callback or model turn is involved.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ResilientWS, rejectWsRequests, startWsRequest } from '../shared/fleet-transport.mjs'
import { validateHostedEventsConfig } from '../shared/hosted-events-config.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const sleep = ms => new Promise(done => setTimeout(done, ms))
const WORKER = 'fleet:bridge-worker'
const THREAD = 'session_bridgetest'

test('the hosted stdio bridge starts through a deployed runtime symlink', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-bridge-runtime-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const runtime = join(dir, 'testing-current')
  symlinkSync(repo, runtime, 'dir')
  const entry = join(runtime, 'scripts', 'hosted-mcp-bridge.mjs')
  const launch = promisify(execFile)('/bin/sh', ['-c', 'exec "$1" "$2"', 'tlda-bridge', process.execPath, entry], {
    env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, timeout: 5000,
  })
  await assert.rejects(launch, error => {
    assert.equal(error.code, 1)
    assert.equal(error.stdout, '')
    assert.match(error.stderr, /^tlda hosted bridge: Invalid URL\r?\n$/)
    return true
  })
})

function startBridge(env) {
  const child = spawn(process.execPath, [join(repo, 'scripts/hosted-mcp-bridge.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const waiting = new Map(); let serial = 0, stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line)
    waiting.get(message.id)?.(message); waiting.delete(message.id)
  })
  const request = (method, params) => new Promise((done, fail) => {
    const id = ++serial
    const timer = setTimeout(() => fail(new Error(`bridge ${method} timed out; stderr: ${stderr}`)), 30000)
    waiting.set(id, message => { clearTimeout(timer); done(message) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n')
  })
  const notify = method => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n')
  const stop = () => new Promise(done => { child.once('exit', done); child.stdin.end() })
  return { request, notify, stop }
}

test('Claude-style stdio client reads, acknowledges and replies through the hosted bridge', { timeout: 60000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'tlda-hosted-bridge-'))
  const configDir = join(state, 'config'); mkdirSync(configDir)
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port; await new Promise(done => probe.close(done))
  const base = `http://127.0.0.1:${port}`
  const operator = randomBytes(32).toString('hex'), token = randomBytes(32).toString('hex')
  // TLDA_TLS_CERT/KEY: plain HTTP whatever certificate HOME holds (as 2154586a0); the paths never exist.
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'bridge-test', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: operator, TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_TLS_CERT: join(state, 'no-tls', 'cert.pem'), TLDA_TLS_KEY: join(state, 'no-tls', 'key.pem'), HOSTED_BRIDGE_TOKEN: token })
  // No callback origin: the bridge needs tools only, never a webhook.
  const paper = {
    recipientId: 'fleet:paper-test', hostedThreadId: 'paper-test', tokenEnv: 'TLDA_PAPER_ASSISTANT_TOKEN',
    paperAssistant: { projects: { 'paper-example': { 'revision/manuscript.tex': 'Approved manuscript' } } },
    fleetChat: { mode: 'scoped', to: `${WORKER} | fleet:test-sender` },
  }
  env[paper.tokenEnv] = randomBytes(32).toString('hex')
  const hostedEvents = { namespace: 'bridge-test', callbackOrigins: [], bindings: [
    { recipientId: WORKER, hostedThreadId: THREAD, tokenEnv: 'HOSTED_BRIDGE_TOKEN' },
    paper,
  ] }
  validateHostedEventsConfig(hostedEvents)
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true,
    uploadDir: join(state, 'uploads'), hostedEvents }))
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: bridge-test\n  values:\n    bridge-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)
  const oldConfig = process.env.TLDA_CONFIG_DIR; process.env.TLDA_CONFIG_DIR = configDir
  const { FleetStore } = await import('../server/lib/fleet-store.mjs')
  const store = new FleetStore(env.TLDA_FLEET_DB, { taskDoc: false })
  await store.upsertAgent({ id: WORKER, friendly_name: 'bridge-worker', human: false, dead: false })
  await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
  await store.upsertAgent({ id: paper.recipientId, friendly_name: 'paper-test', human: false, dead: false })
  store.close()
  if (oldConfig === undefined) delete process.env.TLDA_CONFIG_DIR; else process.env.TLDA_CONFIG_DIR = oldConfig

  const bridgeEnv = { PATH: process.env.PATH, TLDA_FLEET_SERVER: base, TLDA_HOSTED_RECIPIENT: WORKER, TLDA_HOSTED_THREAD_ID: THREAD, TLDA_HOSTED_TOKEN: token }
  let pid, wire
  const bridges = []
  try {
    const start = `import {spawnDetachedServer} from ${JSON.stringify(join(repo, 'cli/lib/server-start.mjs'))}; console.log(spawnDetachedServer({serverScript:${JSON.stringify(join(repo, 'server/unified-server.mjs'))},port:${port},logFile:${JSON.stringify(join(state, 'server.log'))},reclaimPort:false}));`
    // Started before the server exists, as when Claude Code launches MCP
    // servers ahead of a session hook's network; its thread comes from the
    // cloud session id rather than TLDA_HOSTED_THREAD_ID.
    const { TLDA_HOSTED_THREAD_ID: _explicit, ...sessionEnv } = bridgeEnv
    const early = startBridge({ ...sessionEnv, TLDA_HOSTED_RECIPIENT: 'fleet:inherited-parent', TLDA_HOSTED_THREAD_ID: 'session_inherited', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_bridgetest' }); bridges.push(early)
    const earlyInit = early.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: 'test' } })
    await sleep(1500)
    pid = Number(execFileSync(process.execPath, ['--input-type=module', '-e', start], { cwd: repo, env, encoding: 'utf8', timeout: 10000 }).trim())
    let healthy = false
    for (let i = 0; i < 150 && !healthy; i++) {
      try { healthy = (await fetch(base + '/api/health', { signal: AbortSignal.timeout(5000) })).ok } catch {}
      if (!healthy) await sleep(100)
    }
    assert.ok(healthy, 'server never became healthy')

    const pending = new Map()
    let resolveOpen, rejectOpen
    const opened = new Promise((done, fail) => { resolveOpen = done; rejectOpen = fail })
    wire = new ResilientWS({
      url: () => base.replace('http:', 'ws:') + '/ws/fleet', label: 'bridge-test', connectAttemptTimeoutMs: 5000,
      onOpen: () => resolveOpen(),
      onMessage: message => {
        const request = pending.get(message.id)
        if (!request) return
        if (message.error) request.reject(new Error(JSON.stringify(message.error)))
        else request.resolve(message.result)
      },
      onClose: reason => { rejectOpen(new Error(`Fleet wire closed: ${reason}`)); rejectWsRequests(pending, request => new Error(`closed during ${request.type}: ${reason}`)) },
    })
    wire.connect(); await opened
    let serial = 0
    const rpc = (type, payload) => { const id = `bridge-${++serial}`; return startWsRequest({ pending, id, type, deadlineMs: 10000, send: () => wire.send({ id, type, ...payload }) }) }

    const earlyResult = await earlyInit
    assert.ok(earlyResult.result, `early bridge failed: ${JSON.stringify(earlyResult.error)}`)
    assert.deepEqual((await early.request('tools/call', { name: 'hosted_binding', arguments: {} })).result.structuredContent, { recipient_id: WORKER, hosted_thread_id: THREAD })

    const bridge = startBridge(bridgeEnv); bridges.push(bridge)
    const init = await bridge.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: 'test' } })
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.match(init.result.instructions, /hosted_binding/)
    bridge.notify('notifications/initialized')
    const names = (await bridge.request('tools/list')).result.tools.map(tool => tool.name)
    for (const name of ['hosted_binding', 'inbox', 'ack_inbox', 'reply']) assert.ok(names.includes(name), `${name} missing from ${names}`)
    const bound = await bridge.request('tools/call', { name: 'hosted_binding', arguments: {} })
    assert.deepEqual(bound.result.structuredContent, { recipient_id: WORKER, hosted_thread_id: THREAD })

    const sent = await rpc('chat', { from: 'fleet:test-sender', to: WORKER, message: 'Compute 6 times 7.', _tempId: 'bridge-input' })
    const inbox = (await bridge.request('tools/call', { name: 'inbox', arguments: {} })).result
    assert.equal(inbox.isError, false)
    assert.ok(inbox.structuredContent.messages.some(row => row.id === sent.event_ids[0]))
    const acked = await bridge.request('tools/call', { name: 'ack_inbox', arguments: { fetched_receipt: inbox.structuredContent.fetched_receipt, event_ids: sent.event_ids } })
    assert.deepEqual(acked.result.structuredContent.event_ids, sent.event_ids)
    const replied = await bridge.request('tools/call', { name: 'reply', arguments: { event_id: sent.event_ids[0], message: 'Computed result: 42', request_id: 'bridge-result' } })
    assert.equal(replied.result.structuredContent.ok, true)
    const senderInbox = await rpc('my-task', { agent: 'fleet:test-sender' })
    const reply = senderInbox.messages.find(row => row.id === replied.result.structuredContent.event_ids[0])
    assert.equal(reply?.from, WORKER); assert.equal(reply?.text, 'Computed result: 42')

    {
      const sender = 'fleet:test-sender'
      const assistant = startBridge({ ...bridgeEnv, TLDA_HOSTED_RECIPIENT: paper.recipientId,
        TLDA_HOSTED_THREAD_ID: paper.hostedThreadId, TLDA_HOSTED_TOKEN: env[paper.tokenEnv] })
      bridges.push(assistant)
      const registration = await assistant.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'paper-assistant-test', version: '1' } })
      assert.equal(registration.result.serverInfo.name, 'tlda-hosted')
      const catalog = await assistant.request('tools/list')
      assert.deepEqual(catalog.result.tools.map(tool => tool.name).sort(), ['ack_inbox', 'chat', 'documents', 'hosted_binding', 'inbox', 'ref'])
      const request = (name, args = {}) => assistant.request('tools/call', { name, arguments: args })
      const call = async (name, args) => {
        const response = await request(name, args)
        assert.ok(response.result?.structuredContent && !response.result.isError, JSON.stringify(response.error ?? response.result?.content))
        return response.result.structuredContent
      }
      assert.deepEqual(await call('hosted_binding'), { recipient_id: paper.recipientId, hosted_thread_id: paper.hostedThreadId,
        paper_assistant: { projects: paper.paperAssistant.projects, fleet_chat: paper.fleetChat } })
      assert.deepEqual((await call('documents')).papers, [{ project: 'paper-example', root: 'revision/manuscript.tex', title: 'Approved manuscript' }])
      for (const to of [sender, 'test-sender', `${WORKER} | ${sender}`]) {
        const refused = await request('chat', { to, message: 'Out of scope' })
        assert.match(refused.result?.content?.[0]?.text ?? refused.error?.message, /outside the approved messaging scope/)
      }
      const sent = await call('chat', { to: WORKER, message: 'Please reply to this message', request_id: 'paper-check' })
      const [outbound] = sent.event_ids
      const unrelated = await rpc('chat', { from: WORKER, to: paper.recipientId, message: 'Unrelated, although addressed', _tempId: 'paper-unrelated' })
      const response = await rpc('chat', { from: WORKER, to: paper.recipientId, message: 'An authorized reply', metadata: { reply_to: outbound }, _tempId: 'paper-reply' })
      const inbox = await call('inbox')
      assert.equal(inbox.unread_count, 1)
      assert.deepEqual(inbox.messages.map(m => [m.id, m.from, m.text, m.reply_to]), [[response.event_ids[0], WORKER, 'An authorized reply', outbound]])
      for (const name of ['reply', 'attachment', 'roster', 'thread', 'search', 'tasks', 'view', 'lean_build']) {
        const refusal = await request(name, { event_id: unrelated.event_ids[0], request_id: 'legacy', message: 'Refuse' })
        assert.match(refusal.result?.content?.[0]?.text ?? refusal.error?.message, /Tool unavailable for the paper assistant/)
      }
      const receipt = inbox.fetched_receipt
      const invalidAck = await request('ack_inbox', { fetched_receipt: receipt, event_ids: unrelated.event_ids })
      assert.match(invalidAck.result?.content?.[0]?.text ?? invalidAck.error?.message, /items in this unexpired fetched receipt/)
      assert.deepEqual((await call('ack_inbox', { fetched_receipt: receipt, event_ids: response.event_ids })).event_ids, response.event_ids)
      assert.deepEqual((await call('inbox')).messages, [])
    }
    // Server refusals reach the client with their own wording.
    const badArgs = await bridge.request('tools/call', { name: 'ack_inbox', arguments: { fetched_receipt: 'forged.receipt', event_ids: [1] } })
    assert.match(badArgs.error.message, /refused.*Invalid fetched receipt/)

    // Controls: a binding the server does not hold, and a credential it rejects.
    const mismatched = startBridge({ ...bridgeEnv, TLDA_HOSTED_THREAD_ID: 'session_someoneelse' }); bridges.push(mismatched)
    const refusedInit = await mismatched.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: 'test' } })
    assert.match(refusedInit.error.message, /refused \(HTTP 403\): Forbidden hosted recipient/)
    const wrongToken = startBridge({ ...bridgeEnv, TLDA_HOSTED_TOKEN: randomBytes(32).toString('hex') }); bridges.push(wrongToken)
    const unauthorized = await wrongToken.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: 'test' } })
    assert.match(unauthorized.error.message, /refused \(HTTP 401\): Unauthorized hosted recipient/)
  } catch (error) {
    try { error.message += '\nDisposable unified-server log:\n' + readFileSync(join(state, 'server.log'), 'utf8') } catch {}
    throw error
  } finally {
    await Promise.all(bridges.map(bridge => bridge.stop()))
    wire?.close()
    if (pid) {
      try { process.kill(pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
      for (let i = 0; i < 100; i++) {
        let alive
        try { const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); alive = !!stat && !stat.startsWith('Z') }
        catch (error) { if (error.status !== 1) throw error; alive = false }
        if (!alive) break
        await sleep(100)
      }
    }
    rmSync(state, { recursive: true, force: true })
  }
})

test('cloud recipient discovery pins the own-session result and refuses a mismatched old server', async () => {
  const { createHostedBridge } = await import('./hosted-mcp-bridge.mjs')
  assert.throws(() => createHostedBridge({ server: 'https://example.ts.net', recipient: WORKER, token: 'x'.repeat(64) }), /No hosted thread/)
  let returnedRecipient = WORKER, returnedThread = THREAD
  const names = []
  const bridge = createHostedBridge({ server: 'https://example.ts.net', thread: THREAD, token: 'x'.repeat(64), fetchImpl: async (_url, options) => {
    assert.equal(options.headers['X-Tlda-Hosted-Thread'], THREAD)
    const body = JSON.parse(options.body); names.push(body.params.name)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', structuredContent: { recipient_id: returnedRecipient, hosted_thread_id: returnedThread } } }), { headers: { 'content-type': 'application/json' } })
  } })
  assert.equal((await bridge.handle({ method: 'tools/call', params: { name: 'hosted_binding' } })).structuredContent.recipient_id, WORKER)
  returnedRecipient = 'fleet:other'
  await assert.rejects(bridge.handle({ method: 'tools/call', params: { name: 'inbox' } }), /no tool was called/)
  returnedRecipient = WORKER; returnedThread = 'session_old'
  await assert.rejects(bridge.handle({ method: 'tools/call', params: { name: 'inbox' } }), /no tool was called/)
  assert.deepEqual(names, ['hosted_binding', 'hosted_binding', 'hosted_binding'])
})

test('an unreachable server is waited out to the deadline, then reported; a refusal is not retried', async () => {
  const { createHostedBridge, cloudSessionThread } = await import('./hosted-mcp-bridge.mjs')
  assert.equal(cloudSessionThread({ CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_01Abc' }), 'session_01Abc')
  assert.equal(cloudSessionThread({}), undefined)
  let clock = 0, calls = 0
  const down = createHostedBridge({ server: 'http://127.0.0.1:9', recipient: WORKER, thread: THREAD, token: 'x'.repeat(32), connectWaitMs: 5000, now: () => clock, sleep: async ms => { clock += ms },
    fetchImpl: async () => { calls++; throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }) } })
  await assert.rejects(down.handle({ method: 'initialize', params: { protocolVersion: '2025-06-18' } }), /Could not reach http:\/\/127\.0\.0\.1:9: ENOTFOUND; still unreachable after 6 attempts over 5s.*reconnect with \/mcp/)
  assert.equal(calls, 6)
  calls = 0
  const refusing = createHostedBridge({ server: 'http://127.0.0.1:9', recipient: WORKER, thread: THREAD, token: 'x'.repeat(32), connectWaitMs: 5000, now: () => clock, sleep: async ms => { clock += ms },
    fetchImpl: async () => { calls++; return new Response(JSON.stringify({ error: 'Unauthorized hosted recipient' }), { status: 401, headers: { 'content-type': 'application/json' } }) } })
  await assert.rejects(refusing.handle({ method: 'initialize', params: { protocolVersion: '2025-06-18' } }), /HTTP 401/)
  assert.equal(calls, 1)
})
