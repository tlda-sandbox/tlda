// Two chats through the public front door to the real unified server: each logs in as its own agent, one
// messages the other through ordinary fleet chat, and both survive a restart.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { ResilientWS, startWsRequest } from '../../shared/fleet-transport.mjs'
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

// An agent for a web chat, started from tlda on the real server, and what a bot is told of it.
test('a web chat started from tlda has its name and task before it comes, and a bot can see that mail waits for it', { timeout: 60000 }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'tlda-web-chat-wire-')), configDir = join(state, 'config'); mkdirSync(configDir)
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port; await new Promise(done => probe.close(done))
  const base = `http://127.0.0.1:${port}`, tokens = { TLDA_CHAT_LOGIN_TOKEN: randomBytes(32).toString('hex'), TLDA_GEMINI_CHAT_LOGIN_TOKEN: randomBytes(32).toString('hex') }
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].filter(name => process.env[name]).map(name => [name, process.env[name]]))
  Object.assign(env, tokens, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'web-chat-test', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: randomBytes(32).toString('hex'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_TLS_CERT: join(state, 'none'), TLDA_TLS_KEY: join(state, 'none') })
  const plain = { initializeClient: true, chatMessages: 'all', fleetRead: true, fleetChat: { mode: 'local' } }
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: join(state, 'uploads'),
    hostedEvents: { namespace: 'web-chat-test', callbackOrigins: [], bindings: [
      { recipientId: 'fleet:claude-ai-connector', hostedThreadId: 'claude-ai', tokenEnv: 'TLDA_CHAT_LOGIN_TOKEN', chatLogin: {}, ...plain },
      { recipientId: 'fleet:gemini-connector', hostedThreadId: 'gemini', tokenEnv: 'TLDA_GEMINI_CHAT_LOGIN_TOKEN', chatLogin: { prefix: 'gemini' }, ...plain },
    ] } }))
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: web-chat-test\n  values:\n    web-chat-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)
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
  try {
    await start()
    // As the form and delegate do it: the agent and its task are there first, and
    // the chat takes it over by its name.
    const auth = { authorization: 'Bearer ' + readWrite }
    assert.deepEqual((await (await fetch(`${base}/api/health`, { headers: auth })).json()).places.google.models.map(model => model.alias), ['carbon', 'neon', 'helium'])
    const offered = await (await fetch(`${base}/api/fleet/spawn-availability?machine=google&target=fresh-spawn-current`, { headers: auth })).json()
    assert.deepEqual(offered.capabilities.harnesses.web.models, [{ alias: 'carbon' }, { alias: 'neon' }, { alias: 'helium' }])
    assert.equal(offered.capabilities.harnesses.claude, undefined, 'and nothing of another place')
    const pending = new Map(); let serial = 0
    const wire = await new Promise((done, fail) => {
      const link = new ResilientWS({ url: () => base.replace('http:', 'ws:') + '/ws/fleet', label: 'web-chat-wire', connectAttemptTimeoutMs: 5000, headers: () => auth,
        onOpen: () => done(link), onClose: reason => fail(new Error(reason)),
        onMessage: message => { const request = pending.get(message.id); if (request) message.error ? request.reject(new Error(JSON.stringify(message.error))) : request.resolve(message.result) } })
      link.connect()
    })
    t.after(() => wire.close())
    const rpc = (type, body) => { const id = `web-${++serial}`; return startWsRequest({ pending, id, type, deadlineMs: 10000, send: () => wire.send({ ...body, id, type }) }) }
    await assert.rejects(rpc('web-chats', {}), /for a bot logged in/)
    await rpc('register', { agent_id: 'fleet:person', name: 'person', human: true })
    await rpc('login', { name: 'person' })
    await assert.rejects(rpc('web-chats', {}), /for a bot logged in/, 'nor a person')
    const launch = body => rpc('cloud-launch', { machine: 'google', model: 'neon', operation_id: randomBytes(8).toString('hex'), ...body })
    const made = await launch({ name: 'reader', delegate: { description: 'Read the proof', message: 'Read it closely.' } })
    assert.equal(made.status, 'completed'); assert.equal(made.assigned_name, 'reader'); assert.ok(made.task_id)
    const reader = await call(tokens.TLDA_GEMINI_CHAT_LOGIN_TOKEN, 'reattach', { agent: 'reader' })
    assert.equal(reader.recipient_id, made.agent_id); assert.equal(reader.unread_count, 1)
    assert.deepEqual(reader.open_tasks.map(task => [task.id, task.text]), [[made.task_id, 'Read the proof\nRead it closely.']])
    assert.equal((await launch({ name: 'reader' })).assigned_name, 'reader-jr', 'a taken name rotates')
    await assert.rejects(launch({ name: 'two words' }), /refused: a name here is one word/)
    // An ordinary agent has no use for it.
    await rpc('mint-shell', { agent_id: 'fleet:ordinary', kind: 'claude', shell: true })
    await rpc('login', { machine_id: 'box', env_name: 'web-chat-test', daemon_key: 'box:web-chat-test', tmux_session: 'x', agent_id: 'fleet:ordinary', name: 'ordinary', kind: 'claude' })
    await assert.rejects(rpc('web-chats', {}), /for a bot logged in/)
    await rpc('mint-shell', { agent_id: 'fleet:some-bot', kind: 'bot', shell: true })
    await rpc('login', { machine_id: 'box', env_name: 'web-chat-test', daemon_key: 'box:web-chat-test', tmux_session: 'x', agent_id: 'fleet:some-bot', name: 'some-bot', kind: 'bot', labels: ['bot'] })
    const { chats } = await rpc('web-chats', {})
    assert.deepEqual(chats.map(({ name, connector, unread }) => [name, connector, unread.length]).sort(), [['reader', 'fleet:gemini-connector', 1], ['reader-jr', 'fleet:gemini-connector', 0]])
    assert.doesNotMatch(JSON.stringify(chats), /proof|closely/)
    // Its mail waits for an email, and the sender is told so.
    const sent = await rpc('chat', { to: made.agent_id, message: 'And the appendix.' })
    assert.match(sent.receipts[0].reason, /waits in their inbox until an email starts the chat/)
  } catch (error) {
    error.message += '\nServer log:\n' + readFileSync(logPath, 'utf8').slice(-4000)
    throw error
  } finally { await stop(); rmSync(state, { recursive: true, force: true }) }
})
