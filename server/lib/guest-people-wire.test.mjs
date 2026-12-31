// Somebody who opens tlda with no name is a guest: they can look at everything
// they could before, and are stored as a person only when they first do
// something, before that first thing is handled. Run on a real server.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import WebSocket from 'ws'
import { guestIsOnlyLooking } from './guest-people.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

async function serve(t, serverConfig = {}, headers = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'guest-people-'))
  const configDir = join(dir, 'config')
  mkdirSync(configDir)
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify(serverConfig))
  writeFileSync(join(configDir, 'daemon.yaml'), ['environments:', '  default: wire-test', '  values:', '    wire-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""', ''].join('\n'))
  process.env.TLDA_CONFIG_DIR = configDir
  process.env.TLDA_CLASSROOM_DB = join(dir, 'classroom.db')
  process.env.TLDA_TLS_CERT = join(dir, 'no-cert.pem')
  process.env.TLDA_TLS_KEY = join(dir, 'no-key.pem')
  const port = await unusedPort(), fleetDb = join(dir, 'fleet.db')
  const server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb })
  const sockets = []
  t.after(async () => { for (const ws of sockets) ws.terminate(); await stopServer(server); rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) })
  const read = (sql, ...args) => { const db = new Database(fleetDb, { readonly: true }); try { return db.prepare(sql).all(...args) } finally { db.close() } }
  const browser = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/fleet`, { headers })
    sockets.push(ws)
    const waiting = new Map()
    ws.on('message', raw => { const m = JSON.parse(raw); const w = waiting.get(m.id); if (!w) return; waiting.delete(m.id); m.error ? w.reject(new Error(m.error.message || m.error)) : w.resolve(m.result) })
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    let n = 0
    const send = (type, body = {}) => new Promise((resolve, reject) => {
      const id = `${type}-${++n}`; waiting.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, type, ...body }))
      setTimeout(() => reject(new Error(`${type} was not answered`)), 15_000).unref()
    })
    return { ws, send }
  }
  const person = id => read('SELECT * FROM agents WHERE id = ?', id)[0]
  const get = path => fetch(`http://127.0.0.1:${port}${path}`).then(r => r.json())
  return { browser, read, person, get }
}

const guest = (name, more = {}) => ({ agent_id: `fleet:${name}`, name, human: true, guest: true, ...more })
const until = async (what, check) => { for (let i = 0; i < 100; i++) { const found = await check(); if (found) return found; await new Promise(r => setTimeout(r, 50)) } assert.fail(`never happened: ${what}`) }

test('a guest looks at everything and leaves no person; their first message is a person\'s', async t => {
  const { browser, read, person, get } = await serve(t)
  const owner = await browser()
  await owner.send('register', { agent_id: 'fleet:reader', name: 'reader', human: true })
  assert.equal(person('fleet:reader').human, 1, 'somebody with a name is stored at once, as before')

  const visitor = await browser()
  const registered = await visitor.send('register', guest('visitor-1a2b'))
  assert.deepEqual([registered.guest, registered.agent.id, registered.agent.human], [true, 'fleet:visitor-1a2b', true])
  // What a page sends by itself.
  await visitor.send('heartbeat', { agent: 'fleet:visitor-1a2b' })
  await visitor.send('viewing', { agent: 'fleet:visitor-1a2b', context: { project: 'paper' } })
  await visitor.send('prefs-set', { user: 'fleet:visitor-1a2b', key: 'theme', value: 'dark' })
  assert.equal((await visitor.send('prefs-get-all', { user: 'fleet:visitor-1a2b' })).theme, 'dark')
  const listed = (await visitor.send('agents-page', { limit: 10 })).agents.map(a => a.id)
  assert.deepEqual([listed.includes('fleet:reader'), listed.includes('fleet:visitor-1a2b')], [true, false])
  await visitor.send('subscribe-filter', { subId: 's', filter: null, humanId: 'fleet:visitor-1a2b', humanName: 'visitor-1a2b', window: 20 })
  // Choosing a model or project for an agent does not refuse them.
  const models = await get('/api/fleet/spawn-availability?target=fresh-spawn-current&user=fleet:visitor-1a2b')
  assert.doesNotMatch(String(models.error), /not registered/)
  const projects = await get('/api/projects?purpose=mint&user=fleet:visitor-1a2b')
  assert.doesNotMatch(String(projects.error), /registered reader/)
  assert.equal(person('fleet:visitor-1a2b'), undefined)
  assert.equal(read("SELECT COUNT(*) n FROM events WHERE from_id = 'fleet:visitor-1a2b'")[0].n, 0)

  // Two sent together: one person, both messages theirs.
  const chat = text => visitor.send('chat', { from: 'fleet:visitor-1a2b', to: 'reader', message: text })
  await Promise.all([chat('first'), chat('second')])
  const row = person('fleet:visitor-1a2b')
  assert.deepEqual([row.human, row.dead, row.friendly_name], [1, 0, 'visitor-1a2b'])
  assert.equal(read("SELECT COUNT(*) n FROM events WHERE from_id = 'fleet:visitor-1a2b' AND type = 'chat'")[0].n, 2)
  assert.deepEqual(read("SELECT type, text FROM events WHERE from_id = 'fleet:visitor-1a2b' AND type = 'register'").map(e => e.text), ['visitor-1a2b registered', 'initial labels'], 'registered once')
  assert.equal(read("SELECT COUNT(*) n FROM recipients WHERE agent_id = 'fleet:reader'")[0].n >= 2, true)
  assert.ok(read("SELECT COUNT(*) n FROM subscriptions WHERE owner = 'fleet:visitor-1a2b'")[0].n > 0, 'replies reach them')
  await until('shown as here', () => read("SELECT status FROM runtime_status_history WHERE fleet_id = 'fleet:visitor-1a2b' AND to_ts IS NULL")[0]?.status === 'here')

  // The reply goes to them, and a reload is the same person.
  await owner.send('chat', { from: 'fleet:reader', to: 'visitor-1a2b', message: 'hello' })
  assert.equal(read("SELECT COUNT(*) n FROM recipients r JOIN events e ON e.id = r.event_id WHERE r.agent_id = 'fleet:visitor-1a2b' AND e.text = 'hello'")[0].n, 1)
  visitor.ws.close()
  const reloaded = await browser()
  assert.equal((await reloaded.send('login', { name: 'visitor-1a2b' })).id, 'fleet:visitor-1a2b')
})

test('a guest who reloads is still a guest; a mark, or a resent registration, keeps them whole', async t => {
  const { browser, person } = await serve(t)
  const first = await browser()
  await first.send('register', guest('oscar-9z9z'))
  first.ws.close()
  const again = await browser()
  await assert.rejects(again.send('login', { name: 'oscar-9z9z' }), /No agent named "oscar-9z9z"/)
  assert.equal((await again.send('register', guest('oscar-9z9z'))).guest, true)
  assert.equal(person('fleet:oscar-9z9z'), undefined)
  await again.send('save-person')
  assert.equal(person('fleet:oscar-9z9z').human, 1)
  assert.equal((await again.send('register', guest('oscar-9z9z'))).guest, undefined, 'somebody stored is not a guest again')

  // The connection drops after the server answered: the browser sends the same
  // operation on a new one and gets the stored answer.
  const operation = guest('bert-7x7x', { operation_id: 'register-once' })
  const lost = await browser()
  await lost.send('register', operation)
  lost.ws.close()
  const resent = await browser()
  assert.equal((await resent.send('register', operation)).guest, true)
  await resent.send('chat', { from: 'fleet:bert-7x7x', to: 'oscar-9z9z', message: 'hi' })
  assert.equal(person('fleet:bert-7x7x').human, 1)
})

test('where the live connection needs permission, a guest who has it is no different', async t => {
  process.env.TLDA_TOKEN_AGENT = 'viewer-with-permission'
  t.after(() => { delete process.env.TLDA_TOKEN_AGENT })
  const { browser, person } = await serve(t, { tokenGating: true, tokensFromEnvironmentOnly: true, requireFleetAuthentication: true }, { Authorization: 'Bearer viewer-with-permission' })
  const visitor = await browser()
  await visitor.send('register', guest('count-5c5c'))
  assert.ok((await visitor.send('agents-page', { limit: 10 })).agents.length)
  assert.equal(person('fleet:count-5c5c'), undefined)
  // Storing them must not close the connection under the other messages in flight.
  await Promise.all([visitor.send('save-person'), visitor.send('agents-page', { limit: 10 }), visitor.send('heartbeat', { agent: 'fleet:count-5c5c' })])
  assert.equal(person('fleet:count-5c5c').human, 1)
  await visitor.send('agents-page', { limit: 10 })
  assert.equal(visitor.ws.readyState, 1)
})

test('only named kinds of looking leave a guest unsaved', () => {
  for (const type of ['chat', 'delegate', 'spawn', 'cloud-launch', 'label', 'save-person', 'chat-mark', 'a-type-added-later']) assert.equal(guestIsOnlyLooking(type), false, type)
})
