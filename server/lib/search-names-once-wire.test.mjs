// Opening a thread by name (`A <> B`) writes each name out four times. Every
// lookup is a turn in the search process's queue, so one request looks a name
// up once, and answers as before.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import { FleetStore } from './fleet-store.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

test('a thread between two names looks each name up once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'search-names-once-'))
  const configDir = join(dir, 'config')
  mkdirSync(configDir)
  writeFileSync(join(configDir, 'server.yaml'), '{}')
  writeFileSync(join(configDir, 'daemon.yaml'), ['environments:', '  default: wire-test', '  values:', '    wire-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""', ''].join('\n'))
  Object.assign(process.env, { TLDA_CONFIG_DIR: configDir, TLDA_CLASSROOM_DB: join(dir, 'classroom.db'), TLDA_TLS_CERT: join(dir, 'none'), TLDA_TLS_KEY: join(dir, 'none') })
  const fleetDb = join(dir, 'fleet.db'), store = new FleetStore(fleetDb, { taskDoc: false })
  for (const name of ['ada', 'bob', 'cyd']) store.upsertAgent({ id: `fleet:${name}`, friendly_name: name, registered_at: '2026-01-01T00:00:00.000Z', last_seen: '2026-01-01T00:00:00.000Z', labels: [], human: false })
  const say = (from, to, text) => {
    const at = '2026-02-01T00:00:00.000Z'
    const id = store.db.prepare("INSERT INTO events (type, timestamp, from_id, text) VALUES ('chat', ?, ?, ?)").run(at, `fleet:${from}`, text).lastInsertRowid
    store.db.prepare('INSERT INTO recipients VALUES (?, ?, ?, 1)').run(id, `fleet:${to}`, at)
  }
  say('ada', 'bob', 'to bob'); say('bob', 'ada', 'to ada'); say('ada', 'cyd', 'to cyd')
  // `ada` is a living agent's name and a label two others carry; `bob` is only a name.
  for (const [id, dead] of [['old-1', true], ['old-2', false]]) store.db.prepare("INSERT INTO agents (id, friendly_name, labels, registered_at, last_seen, dead, human, metadata) VALUES (?, ?, '[\"ada\"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?, 0, '{}')").run(`fleet:${id}`, id, dead ? 1 : 0)
  say('old-1', 'bob', 'from a carrier')
  store.close()
  const port = await unusedPort()
  // Every statement is logged, by the search process too.
  const server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb, env: { TLDA_SLOWQUERY_MS: '0' } })
  t.after(async () => { await stopServer(server); rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/fleet`)
  t.after(() => ws.terminate())
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const search = body => new Promise((resolve, reject) => {
    ws.on('message', raw => { const m = JSON.parse(raw); if (m.id === body.id) m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result) })
    ws.send(JSON.stringify({ type: 'fleet-search', me: 'fleet:ada', historyOnly: true, eventOnly: true, limit: 20, ...body }))
  })

  const result = await search({ id: 'thread', filterExpression: 'ada <> bob' })
  assert.deepEqual((result.results || result).map(row => row.text).sort(), ['from a carrier', 'to ada', 'to bob'])
  assert.deepEqual(result.alsoLabels, [{ name: 'ada', id: 'fleet:ada', others: 2 }])
  const one = await search({ id: 'one', filterExpression: 'fleet:ada <> bob' })
  assert.deepEqual([one.results.map(row => row.text).sort(), one.alsoLabels], [['to ada', 'to bob'], []])
  await new Promise(resolve => setTimeout(resolve, 300))
  const logged = server.output().split('\n').filter(line => line.includes('[slowquery]') && line.includes('coalesce(last_seen, registered_at')).length

  assert.equal(logged, 3, 'ada and bob, then bob for the second request')
})
