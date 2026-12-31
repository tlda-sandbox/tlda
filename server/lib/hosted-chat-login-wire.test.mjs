// Two chats through the public front door to the real unified server: each logs in as its own agent, one
// messages the other through ordinary fleet chat, and both survive a restart.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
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
  const base = `http://127.0.0.1:${port}`, token = randomBytes(32).toString('hex'), connector = 'fleet:claude-ai-connector'
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'chat-login-test', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: randomBytes(32).toString('hex'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_TLS_CERT: join(state, 'no-tls', 'cert.pem'), TLDA_TLS_KEY: join(state, 'no-tls', 'key.pem'), TLDA_CHAT_LOGIN_TOKEN: token })
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: join(state, 'uploads'), hostedEvents: { namespace: 'chat-login-test', callbackOrigins: [],
    bindings: [{ recipientId: connector, hostedThreadId: 'claude-ai', tokenEnv: 'TLDA_CHAT_LOGIN_TOKEN', initializeClient: true, chatLogin: {}, chatMessages: 'all', fleetRead: true, fleetChat: { mode: 'local' } }] } }))
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: chat-login-test\n  values:\n    chat-login-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)

  const door = createFrontDoor({ token, upstream: base, log: () => {} })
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
    const client = new Client({ name: 'claude-ai', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(publicUrl), { requestInit: { headers: { authorization: 'Bearer ' + token } } }))
    return async (name, args) => {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, false, JSON.stringify(result.content))
      return result.structuredContent
    }
  }
  try {
    let call = await start()
    const a = await call('login', { name: 'chat-a' }), b = await call('login', { name: 'chat-b' })
    const sent = await call('chat', { session_key: a.session_key, to: 'chat-b', message: 'hello from a' })
    assert.ok(sent, 'the real dispatcher accepted the message')
    const texts = async chat => (await call('inbox', { session_key: chat.session_key })).messages.map(message => [message.from, message.text])
    assert.deepEqual(await texts(b), [[a.recipient_id, 'hello from a']])
    assert.deepEqual(await texts(a), [])
    await assert.rejects(call('search', { session_key: a.session_key, agent_id: a.recipient_id, query: 'NEAR(' }), /could not be parsed/)
    await stop()
    call = await start()
    assert.deepEqual(await call('login', { session_key: b.session_key }), { ...b, resumed: true, unread_count: 1 })
    assert.deepEqual(await texts(b), [[a.recipient_id, 'hello from a']])
    const log = readFileSync(logPath, 'utf8')
    for (const secret of [token, a.session_key, b.session_key]) assert.equal(log.includes(secret), false, 'no credential or key in the server log')
  } catch (error) {
    error.message += '\nServer log:\n' + readFileSync(logPath, 'utf8').slice(-6000)
    throw error
  } finally {
    await stop()
    rmSync(state, { recursive: true, force: true })
  }
})
