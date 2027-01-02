// Claude's sign-in and tools against the real tlda server and front door, with
// the door run by its own program and commands. Cloudflare is played by the
// header it adds; the tunnel and what confines the door on a Mac are tested by
// tests/claude-door-mac.sh.
//
//   node tests/claude-door-chain.browser.mjs --keep    leave it running to attack
import '../server/lib/test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright'
import { waitForSandboxServer, watchSpawnedChild } from '../cli/lib/dev-worktree.mjs'
import { spawnDetachedServer } from '../cli/lib/server-start.mjs'
import { createFrontDoor } from '../scripts/hosted-front-door.mjs'
import { createKnock, createSignIn } from './claude-door-sign-in.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url)), runScript = join(repo, 'claude-door/run.mjs')
const NAME = 'door.example.org', PRIVATE = 'https://signin.example-tailnet.ts.net', LOGIN = 'owner@example.org', KEEP = process.argv.includes('--keep')
const run = promisify(execFile)
const sleep = ms => new Promise(done => setTimeout(done, ms))
const listen = (server, host = '127.0.0.1') => new Promise(done => server.listen(0, host, () => done(server.address().port)))
const freePort = async () => { const probe = net.createServer(); const port = await listen(probe); await new Promise(done => probe.close(done)); return port }

test('the whole way in', { timeout: 110_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-door-chain-')), undo = []
  t.after(async () => { if (KEEP) return; for (const step of undo.reverse()) await Promise.resolve(step()).catch(error => console.error(error.message)); await sleep(300); rmSync(dir, { recursive: true, force: true }) })
  const sh = (file, args, options = {}) => run(file, args, { cwd: repo, maxBuffer: 1 << 24, ...options })

  // --- tlda, as deployed: a gate-off server on loopback, and the front door beside it.
  const configDir = join(dir, 'config'); mkdirSync(configDir)
  const tldaPort = await freePort(), base = `http://127.0.0.1:${tldaPort}`, token = randomBytes(32).toString('hex')
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(tldaPort), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'claude-door-test', PROJECTS_DIR: join(dir, 'projects'), TLDA_FLEET_DB: join(dir, 'fleet.db'), TLDA_CLASSROOM_DB: join(dir, 'classroom.db'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_TLS_CERT: join(dir, 'none.pem'), TLDA_TLS_KEY: join(dir, 'none.pem'), TLDA_CHAT_LOGIN_TOKEN: token })
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ uploadDir: join(dir, 'uploads'), hostedEvents: { namespace: 'claude-door-test', callbackOrigins: [],
    bindings: [{ recipientId: 'fleet:claude-ai-connector', hostedThreadId: 'claude-ai', tokenEnv: 'TLDA_CHAT_LOGIN_TOKEN', initializeClient: true, chatLogin: {}, chatProjects: ['notes'], chatMessages: 'all', documentRead: true, fleetRead: true, fleetChat: { mode: 'local' } }] } }))
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: claude-door-test\n  values:\n    claude-door-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(repo)}\nterminalInputAllowed: false\n`)
  let tlda, startup
  spawnDetachedServer({ serverScript: join(repo, 'server/unified-server.mjs'), port: tldaPort, logFile: join(dir, 'server.log'), baseEnv: env, env: {}, onSpawn: child => { tlda = child; startup = watchSpawnedChild(child) } })
  undo.push(() => tlda.kill('SIGKILL'))
  const front = createFrontDoor({ token, upstream: base, log: () => {} })
  const frontPort = await listen(front); undo.push(() => { front.closeAllConnections(); front.close() })

  // --- the door, with the settings its scripts give it.
  const privatePort = await freePort(), publicPort = await freePort()
  writeFileSync(join(dir, 'upstream_token'), token)
  const doorEnv = { PATH: process.env.PATH, DOOR_PUBLIC_URL: `https://${NAME}`, DOOR_PRIVATE_URL: PRIVATE, DOOR_PUBLIC_PORT: publicPort, DOOR_PRIVATE_PORT: privatePort, DOOR_OWNER_LOGIN: LOGIN,
    DOOR_UPSTREAM: `http://127.0.0.1:${frontPort}`, DOOR_UPSTREAM_TOKEN_FILE: join(dir, 'upstream_token'), DOOR_DATABASE: join(dir, 'door.db') }
  const door = (...command) => sh(process.execPath, [runScript, ...command], { env: doorEnv })
  let doorProcess, doorLog = ''
  const stop = async () => { doorProcess?.kill('SIGKILL'); await sleep(200) }
  undo.push(stop)
  const up = () => {
    doorProcess = spawn(process.execPath, [runScript, 'serve'], { env: doorEnv })
    for (const stream of [doorProcess.stdout, doorProcess.stderr]) stream.on('data', chunk => { doorLog += chunk })
  }
  up()
  await waitForSandboxServer(startup, base, join(dir, 'server.log'), { timeoutMs: 40_000 })

  const browser = await chromium.launch(); undo.push(() => browser.close())
  const knock = createKnock(publicPort, NAME)
  const signIn = await createSignIn({ expect: () => door('connect'), browser, knock, publicOrigin: `https://${NAME}`, privateOrigin: PRIVATE, privatePort, login: LOGIN })
  const { claude, approve, renew, save } = signIn
  const answered = async () => { for (let i = 0; i < 50; i++) { const reply = await knock('GET', '/.well-known/oauth-protected-resource/mcp').catch(() => null); if (reply) return reply.status; await sleep(250) } return 'no answer' }
  if (await answered() !== 200) assert.fail(`the door did not come up\n${doorLog}`)
  let id = 0
  const tool = async (provider, name, args = {}) => {
    const reply = await knock('POST', '/mcp', { headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${provider.saved.tokens.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: name === 'tools/list' ? name : 'tools/call', params: name === 'tools/list' ? {} : { name, arguments: args } }) })
    if (reply.status !== 200) throw Object.assign(new Error(`HTTP ${reply.status}`), { status: reply.status })
    return JSON.parse(reply.text).result
  }
  const mine = claude()

  await t.test('the owner saves a passkey with a code from the office, and connects Claude', async () => {
    const said = (await door('add-passkey')).stdout
    const shown = /Terminal within ten minutes: (\S+)$/.exec(await save(/Code: (\S+)/.exec(said)[1]))[1]
    assert.match((await door('confirm-passkey', shown)).stdout, /is in use/)
    await approve(mine)
  })
  await t.test('Claude has every tool dot has, and two chats message each other through the real server', async () => {
    const names = (await tool(mine, 'tools/list')).tools.map(entry => entry.name)
    for (const name of ['ack_inbox', 'annotations', 'chat', 'document_search', 'documents', 'hosted_binding', 'inbox', 'ref', 'roster', 'search', 'tasks', 'thread', 'view']) assert.ok(names.includes(name), `${name} is missing from ${names}`)
    const [a, b] = [(await tool(mine, 'login', { name: 'one' })).structuredContent, (await tool(mine, 'login', { name: 'two' })).structuredContent]
    assert.equal((await tool(mine, 'chat', { session_key: a.session_key, to: b.recipient_id, message: 'hello from one' })).isError, false)
    assert.deepEqual((await tool(mine, 'inbox', { session_key: b.session_key })).structuredContent.messages.map(m => m.text), ['hello from one'])
  })
  await t.test('Claude is not shown a student\'s work or what agents ran', async () => {
    const handIn = 'submission-week1-course-somebody'
    for (const name of ['notes', handIn]) {
      const made = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, title: name, documentRoots: [{ path: 'main.md', format: 'markdown' }] }) })
      assert.ok(made.ok, `${name}: ${await made.text()}`)
    }
    const { session_key } = (await tool(mine, 'login', { name: 'reader' })).structuredContent
    const text = result => JSON.stringify(result)
    const list = await tool(mine, 'documents', { session_key })
    assert.match(text(list), /notes/); assert.doesNotMatch(text(list), /submission-/)
    assert.notEqual((await tool(mine, 'documents', { session_key, project: 'notes' })).isError, true)
    for (const [name, args] of [['documents', {}], ['ref', { file: 'main.md' }], ['document_search', { query: 'xx' }], ['view', {}], ['annotations', {}]]) {
      const refused = await tool(mine, name, { session_key, project: handIn, ...args })
      assert.equal(refused.isError, true, name); assert.match(text(refused), /that a chat may read/, name)
    }
    const ran = await tool(mine, 'thread', { session_key, agent_id: 'fleet:claude-ai-connector', types: ['activity'] })
    assert.equal(ran.isError, true); assert.match(text(ran), /what agents ran/)
  })
  await t.test('a new server address keeps the sign-in: the door is restarted, and Claude does not connect again', async () => {
    const moved = createFrontDoor({ token, upstream: base, log: () => {} }); const port = await listen(moved); undo.push(() => { moved.closeAllConnections(); moved.close() })
    await stop(); front.closeAllConnections(); front.close()
    doorEnv.DOOR_UPSTREAM = `http://127.0.0.1:${port}`; up(); assert.equal(await answered(), 200)
    assert.ok((await tool(mine, 'tools/list')).tools.length)
    await renew(mine); assert.ok((await tool(mine, 'tools/list')).tools.length)
  })
  await t.test('what Claude may do unasked is marked as reading, and sending is not', async () => {
    const reads = Object.fromEntries((await tool(mine, 'tools/list')).tools.map(entry => [entry.name, entry.annotations?.readOnlyHint === true]))
    assert.deepEqual(Object.keys(reads).filter(name => !reads[name]).sort(), ['ack_inbox', 'chat', 'login', 'reattach'])
  })
  await t.test('cut closes it at once, ends the sign-in, and opening it again does not bring that back', async () => {
    const call = tool(mine, 'login', { name: 'three' }).catch(() => {}); await stop(); await call // what `door cut` does first
    assert.match((await door('cancel')).stdout, /Ended 1 sign-in/)
    await assert.rejects(knock('GET', '/.well-known/oauth-protected-resource'))
    up(); assert.equal(await answered(), 200)
    await assert.rejects(tool(mine, 'tools/list'), error => error.status === 401)
    await assert.rejects(renew(mine), error => error.errorCode === 'invalid_grant')
    const again = claude(); await approve(again)
    assert.ok((await tool(again, 'tools/list')).tools.length)
  })
  if (KEEP) {
    console.log(`\nLeft running until you stop this program.\npublic side: 127.0.0.1:${publicPort} (needs the header cf-connecting-ip: 160.79.104.10)\nprivate page: 127.0.0.1:${privatePort} (needs tailscale-user-login: ${LOGIN})\ntlda: ${base}\nfront door: 127.0.0.1:${frontPort}\ncommands: env ${Object.entries(doorEnv).map(([k, v]) => `${k}=${v}`).join(' ')} node ${runScript} <command>\n`)
    await new Promise(done => process.once('SIGINT', done))
  }
})
