// Two chats through the public front door to the real unified server: each logs in as its own agent, one
// messages the other through ordinary fleet chat, and both survive a restart.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { ResilientWS, startWsRequest } from '../../shared/fleet-transport.mjs'
import { createServer as createTlsServer } from 'node:tls'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { waitForSandboxServer, watchSpawnedChild } from '../../cli/lib/dev-worktree.mjs'
import { spawnDetachedServer } from '../../cli/lib/server-start.mjs'
import { createFrontDoor } from '../../scripts/hosted-front-door.mjs'

const sleep = ms => new Promise(done => setTimeout(done, ms))
const repo = fileURLToPath(new URL('../..', import.meta.url))

test('chats log in, message each other and resume on the real server', { timeout: 90000 }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'tlda-chat-login-wire-'))
  const configDir = join(state, 'config'); mkdirSync(configDir)
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port; await new Promise(done => probe.close(done))
  const base = `http://127.0.0.1:${port}`, token = randomBytes(32).toString('hex'), geminiToken = randomBytes(32).toString('hex')
  const connector = 'fleet:claude-ai-connector', geminiConnector = 'fleet:gemini-connector'
  const excludedFile = join(state, 'excluded-agents.txt')
  writeFileSync(excludedFile, 'fleet:excluded-one\n', { mode: 0o600 })
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'chat-login-test', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: randomBytes(32).toString('hex'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_TLS_CERT: join(state, 'no-tls', 'cert.pem'), TLDA_TLS_KEY: join(state, 'no-tls', 'key.pem'), TLDA_CHAT_LOGIN_TOKEN: token, TLDA_GEMINI_CHAT_LOGIN_TOKEN: geminiToken })
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: join(state, 'uploads'), hostedEvents: { namespace: 'chat-login-test', callbackOrigins: [],
    bindings: [
      { recipientId: connector, hostedThreadId: 'claude-ai', tokenEnv: 'TLDA_CHAT_LOGIN_TOKEN', initializeClient: true, chatLogin: {}, chatMessages: 'all', fleetRead: true, fleetChat: { mode: 'local' } },
      { recipientId: geminiConnector, hostedThreadId: 'gemini', tokenEnv: 'TLDA_GEMINI_CHAT_LOGIN_TOKEN', initializeClient: true, chatLogin: { prefix: 'gemini' }, chatMessages: 'own', chatExcludedAgentsFile: excludedFile, fleetRead: true, fleetChat: { mode: 'local' } },
    ] } }))
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: chat-login-test\n  values:\n    chat-login-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)

  const door = createFrontDoor({ tokens: [token, geminiToken], upstream: base, log: () => {} })
  await new Promise(done => door.listen(0, '127.0.0.1', done))
  t.after(() => { door.closeAllConnections(); door.close() })
  const publicUrl = `http://127.0.0.1:${door.address().port}/mcp/hosted`
  const logPath = join(state, 'server.log')
  let running = null
  // The detached child is unref'd, so its exit event alone would not hold this
  // process open; the poll does.
  async function stop() {
    running?.kill('SIGTERM')
    for (let i = 0; i < 100 && running && running.exitCode === null && running.signalCode === null; i++) await sleep(100)
    assert.ok(!running || running.exitCode !== null || running.signalCode !== null, 'the disposable server stopped')
    running = null
  }
  async function start() {
    let startup
    spawnDetachedServer({ serverScript: join(repo, 'server/unified-server.mjs'), port, logFile: logPath, baseEnv: env, env: {},
      onSpawn: child => { running = child; startup = watchSpawnedChild(child) } })
    await waitForSandboxServer(startup, base, logPath, { timeoutMs: 30000 })
    const connect = async (name, tok) => {
      const client = new Client({ name, version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(publicUrl), { requestInit: { headers: { authorization: 'Bearer ' + tok } } }))
      const raw = (tool, args) => client.callTool({ name: tool, arguments: args })
      const call = async (tool, args) => {
        const result = await raw(tool, args)
        assert.equal(result.isError, false, JSON.stringify(result.content))
        return result.structuredContent
      }
      return { call, raw }
    }
    return { claude: await connect('claude-ai', token), gemini: await connect('gemini', geminiToken) }
  }
  try {
    let { claude, gemini } = await start()
    const a = await claude.call('login', { name: 'chat-a' }), b = await claude.call('login', { name: 'chat-b' })
    const g = await gemini.call('login', {})
    assert.match(g.recipient_id, /^fleet:gemini-[a-f0-9]{24}$/)
    assert.match(g.name, /^gemini-[a-f0-9]{8}$/)
    const sent = await claude.call('chat', { session_key: a.session_key, to: 'chat-b', message: 'hello from a' })
    assert.ok(sent, 'the real dispatcher accepted the message')
    const texts = async (actor, chat) => (await actor.call('inbox', { session_key: chat.session_key })).messages.map(message => [message.from, message.text])
    assert.deepEqual(await texts(claude, b), [[a.recipient_id, 'hello from a']])
    assert.deepEqual(await texts(claude, a), [])
    // Gemini cannot read Claude's conversation or use Claude's session key.
    assert.equal((await gemini.raw('hosted_binding', { session_key: a.session_key })).isError, true)
    assert.equal((await gemini.raw('thread', { session_key: g.session_key, agent_id: a.recipient_id })).isError, true)
    await assert.rejects(claude.call('search', { session_key: a.session_key, agent_id: a.recipient_id, query: 'NEAR(' }), /could not be parsed/)
    await stop()
    ;({ claude, gemini } = await start())
    assert.deepEqual(await claude.call('login', { session_key: b.session_key }), { ...b, resumed: true, unread_count: 1 })
    assert.deepEqual(await gemini.call('login', { session_key: g.session_key }), { ...g, resumed: true, unread_count: 0 })
    assert.deepEqual(await texts(claude, b), [[a.recipient_id, 'hello from a']])
    const log = readFileSync(logPath, 'utf8')
    for (const secret of [token, geminiToken, a.session_key, b.session_key, g.session_key]) assert.equal(log.includes(secret), false, 'no credential or key in the server log')
  } catch (error) {
    error.message += '\nServer log:\n' + readFileSync(logPath, 'utf8').slice(-6000)
    throw error
  } finally {
    await stop()
    rmSync(state, { recursive: true, force: true })
  }
})

// The server's own email to a web chat, over a real TLS connection to a stand-in mail server.
test('a message to a web chat that email starts sends one email from the real server', { timeout: 60000 }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'tlda-chat-email-wire-')), configDir = join(state, 'config'); mkdirSync(configDir)
  const key = join(state, 'key.pem'), cert = join(state, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' })
  const mails = [], password = randomBytes(16).toString('hex')
  const smtp = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, socket => {
    let data = null, buffer = '', auth = 0
    socket.on('error', () => {}).write('220 stand-in\r\n')
    socket.on('data', chunk => {
      buffer += chunk
      for (let end; (end = buffer.indexOf('\r\n')) >= 0;) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2)
        if (data) { if (line === '.') { mails.push(data.join('\n')); data = null; socket.write('250 queued\r\n') } else data.push(line) }
        else if (line === 'AUTH LOGIN') { auth = 1; socket.write('334 user\r\n') }
        else if (auth === 1) { auth = 2; socket.write('334 pass\r\n') }
        else if (auth === 2) { auth = 3; socket.write(Buffer.from(line, 'base64').toString() === password ? '235 ok\r\n' : '535 no\r\n') }
        else if (line === 'DATA') { data = []; socket.write('354 go\r\n') }
        else if (line === 'QUIT') socket.end('221 bye\r\n')
        else socket.write('250 ok\r\n')
      }
    })
  })
  await new Promise(done => smtp.listen(0, 'localhost', done)); t.after(() => smtp.close())
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port; await new Promise(done => probe.close(done))
  const base = `http://127.0.0.1:${port}`, tokens = { TLDA_CHAT_LOGIN_TOKEN: randomBytes(32).toString('hex'), TLDA_GEMINI_CHAT_LOGIN_TOKEN: randomBytes(32).toString('hex') }
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].filter(name => process.env[name]).map(name => [name, process.env[name]]))
  Object.assign(env, tokens, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'chat-email-test', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: randomBytes(32).toString('hex'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_TLS_CERT: join(state, 'none'), TLDA_TLS_KEY: join(state, 'none'), TLDA_EMAIL_PASSWORD: password, NODE_EXTRA_CA_CERTS: cert })
  const plain = { initializeClient: true, chatMessages: 'all', fleetRead: true, fleetChat: { mode: 'local' } }
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: join(state, 'uploads'),
    email: { account: 'agents@example.com', transport: { kind: 'smtp', host: 'localhost', port: smtp.address().port, secure: true, username: 'agents@example.com', passwordEnv: 'TLDA_EMAIL_PASSWORD' } },
    hostedEvents: { namespace: 'chat-email-test', callbackOrigins: [], bindings: [
      { recipientId: 'fleet:claude-ai-connector', hostedThreadId: 'claude-ai', tokenEnv: 'TLDA_CHAT_LOGIN_TOKEN', chatLogin: {}, ...plain },
      { recipientId: 'fleet:gemini-connector', hostedThreadId: 'gemini', tokenEnv: 'TLDA_GEMINI_CHAT_LOGIN_TOKEN', chatLogin: { prefix: 'gemini', email: 'owner+tlda@example.com' }, ...plain },
    ] } }))
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: chat-email-test\n  values:\n    chat-email-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)
  const logPath = join(state, 'server.log'), readWrite = env.TLDA_TOKEN_RW
  let running
  const stop = async () => {
    running?.kill('SIGTERM')
    for (let i = 0; i < 100 && running && running.exitCode === null && running.signalCode === null; i++) await sleep(100)
  }
  const start = async () => {
    let startup
    spawnDetachedServer({ serverScript: join(repo, 'server/unified-server.mjs'), port, logFile: logPath, baseEnv: env, env: {}, onSpawn: child => { running = child; startup = watchSpawnedChild(child) } })
    await waitForSandboxServer(startup, base, logPath, { timeoutMs: 30000 })
  }
  const call = async (token, name, args) => {
    const client = new Client({ name: 'chat', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/hosted`), { requestInit: { headers: { authorization: 'Bearer ' + token } } }))
    const result = await client.callTool({ name, arguments: args }); await client.close()
    assert.equal(result.isError, false, JSON.stringify(result.content))
    return result.structuredContent
  }
  const arrived = async count => { for (let i = 0; i < 100 && mails.length < count; i++) await sleep(100); await sleep(300); assert.equal(mails.length, count) }
  try {
    await start()
    const sender = await call(tokens.TLDA_CHAT_LOGIN_TOKEN, 'login', {}), gemini = await call(tokens.TLDA_GEMINI_CHAT_LOGIN_TOKEN, 'login', {})
    await stop(); await start() // it has stopped working, as far as the server knows
    const send = message => call(tokens.TLDA_CHAT_LOGIN_TOKEN, 'chat', { session_key: sender.session_key, to: gemini.name, message })
    await send('the secret plan'); await arrived(1)
    assert.match(mails[0], new RegExp(`^To: owner\\+tlda@example\\.com\\nSubject: \\[tlda\\] ${gemini.name}$`, 'm'))
    assert.match(mails[0], /\n\nYou have mail in tlda\.$/)
    assert.doesNotMatch(mails[0], /secret plan|chat_/)
    await send('and more'); await arrived(1)
    const back = await call(tokens.TLDA_GEMINI_CHAT_LOGIN_TOKEN, 'reattach', { agent: gemini.name })
    assert.equal(back.recipient_id, gemini.recipient_id)
    const { messages, fetched_receipt } = await call(tokens.TLDA_GEMINI_CHAT_LOGIN_TOKEN, 'inbox', { session_key: back.session_key })
    assert.deepEqual(messages.map(message => message.text), ['the secret plan', 'and more'])
    await call(tokens.TLDA_GEMINI_CHAT_LOGIN_TOKEN, 'ack_inbox', { session_key: back.session_key, fetched_receipt, event_ids: messages.map(message => message.id) })
    // Started from tlda, as the form and delegate do: the agent and its task are
    // there first, one email names it, and the chat takes it over by that name.
    const auth = { authorization: 'Bearer ' + readWrite }
    assert.deepEqual((await (await fetch(`${base}/api/health`, { headers: auth })).json()).cloud.web, ['gemini-web'])
    const offered = await (await fetch(`${base}/api/fleet/spawn-availability?machine=cloud&target=fresh-spawn-current`, { headers: auth })).json()
    assert.deepEqual(offered.capabilities.harnesses.web.models, [{ alias: 'gemini-web', description: 'Gemini on the web' }])
    const pending = new Map(); let serial = 0
    const wire = await new Promise((done, fail) => {
      const link = new ResilientWS({ url: () => base.replace('http:', 'ws:') + '/ws/fleet', label: 'web-chat-wire', connectAttemptTimeoutMs: 5000, headers: () => auth,
        onOpen: () => done(link), onClose: reason => fail(new Error(reason)),
        onMessage: message => { const request = pending.get(message.id); if (request) message.error ? request.reject(new Error(JSON.stringify(message.error))) : request.resolve(message.result) } })
      link.connect()
    })
    t.after(() => wire.close())
    const rpc = (type, body) => { const id = `web-${++serial}`; return startWsRequest({ pending, id, type, deadlineMs: 10000, send: () => wire.send({ ...body, id, type }) }) }
    await rpc('register', { agent_id: 'fleet:person', name: 'person', human: true })
    await rpc('login', { name: 'person' })
    const launch = body => rpc('cloud-launch', { machine: 'cloud', model: 'gemini-web', operation_id: randomBytes(8).toString('hex'), ...body })
    const made = await launch({ name: 'reader', delegate: { description: 'Read the proof', message: 'Read it closely.' } })
    assert.equal(made.status, 'completed'); assert.equal(made.assigned_name, 'reader'); assert.ok(made.task_id)
    await arrived(2)
    assert.match(mails[1], /^Subject: \[tlda\] reader$/m)
    assert.doesNotMatch(mails[1], /proof|closely/)
    const reader = await call(tokens.TLDA_GEMINI_CHAT_LOGIN_TOKEN, 'reattach', { agent: 'reader' })
    assert.equal(reader.recipient_id, made.agent_id); assert.equal(reader.unread_count, 1)
    assert.deepEqual(reader.open_tasks.map(task => [task.id, task.text]), [[made.task_id, 'Read the proof\nRead it closely.']])
    assert.equal((await launch({ name: 'reader' })).assigned_name, 'reader-jr', 'a taken name rotates')
    await arrived(2) // no job yet, so nothing to start it for
    await assert.rejects(launch({ name: 'two words' }), /refused: a name here is one word/)
    assert.equal(readFileSync(logPath, 'utf8').includes(password), false)
    assert.equal(readFileSync(logPath, 'utf8').includes('owner+tlda'), false)
  } catch (error) {
    error.message += '\nServer log:\n' + readFileSync(logPath, 'utf8').slice(-4000)
    throw error
  } finally { await stop(); rmSync(state, { recursive: true, force: true }) }
})
