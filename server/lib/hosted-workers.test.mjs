import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createHostedWorkers, hostedWorkerOwner } from './hosted-workers.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-hosted-workers-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')
const DOT = 'fleet:dot'

async function fixture(t) {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  await store.upsertAgent({ id: DOT, friendly_name: 'dot', registered_at: new Date().toISOString(), metadata: {} })
  let clock = Date.parse('2026-12-31T02:00:00Z')
  const report = createHostedWorkers({ fleetStore: store, retire: id => store.markDead(id), now: () => new Date(clock) })
  return { store, tick: minutes => { clock += minutes * 60_000 }, report: args => report(DOT, args),
    live: async () => (await store.getHostedWorkers(DOT)).filter(row => !row.dead).map(row => [row.friendly_name, row.metadata.hosted_worker.status]) }
}
const T = '2026-12-31T01:55:00Z'
const audit = { id: 'w1', started_at: T, name: 'audit deterministic', status: 'running', job: 'Recover the outstanding\n decisions' }

test('a started worker appears under its owner, and repeating the report changes only when it was seen', async t => {
  const f = await fixture(t)
  await f.report({ workers: [audit] })
  f.tick(40)
  await f.report({ workers: [audit] })
  const [row, ...rest] = await f.store.getHostedWorkers(DOT)
  assert.equal(rest.length, 0)
  assert.equal(row.friendly_name, 'dot:audit-deterministic')
  assert.equal(row.parent_agent_id, DOT)
  assert.equal(row.metadata.native_subagent, true)
  assert.deepEqual(row.metadata.hosted_worker, { id: 'w1', status: 'running', job: 'Recover the outstanding decisions', started_at: '2026-12-31T01:55:00.000Z', seen_at: '2026-12-31T02:40:00.000Z' })
  assert.equal(hostedWorkerOwner(row), DOT)
  assert.equal(hostedWorkerOwner(await f.store.getAgent(DOT)), null)
})

test('a complete list ends the running workers it leaves out, and a partial one ends none', async t => {
  const f = await fixture(t)
  await f.report({ workers: [audit, { id: 'w2', started_at: T, name: 'two', status: 'running' }, { id: 'w3', started_at: T, name: 'three', status: 'failed' }] })
  await f.report({ workers: [{ id: 'w2', started_at: T, name: 'two', status: 'running' }] })
  assert.equal((await f.live()).length, 3)
  await f.report({ workers: [{ id: 'w2', started_at: T, name: 'two', status: 'running' }], complete: true })
  assert.deepEqual((await f.live()).sort(), [['dot:three', 'failed'], ['dot:two', 'running']])
  await f.report({ workers: [{ id: 'w3', started_at: T, name: 'three', status: 'finished' }], complete: true })
  assert.deepEqual(await f.live(), [])
})

test('a finished worker is not brought back by a late report, and one only ever seen finished is not listed', async t => {
  const f = await fixture(t)
  await f.report({ workers: [audit] })
  await f.report({ workers: [{ ...audit, status: 'finished' }] })
  assert.equal((await f.report({ workers: [audit] })).workers[0].status, 'finished')
  assert.equal((await f.report({ workers: [{ id: 'w9', started_at: T, name: 'nine', status: 'finished' }] })).workers[0].recorded, false)
  assert.deepEqual(await f.live(), [])
  assert.equal((await f.store.getHostedWorkers(DOT)).length, 1)
})

test('an id used again for a later worker is a new worker', async t => {
  const f = await fixture(t)
  await f.report({ workers: [{ ...audit, status: 'running' }] })
  await f.report({ workers: [{ ...audit, status: 'finished' }] })
  await f.report({ workers: [{ ...audit, started_at: '2026-12-31T09:00:00Z', name: 'second job' }] })
  assert.deepEqual(await f.live(), [['dot:second-job', 'running']])
})

test('malformed reports are refused whole', async t => {
  const f = await fixture(t)
  for (const args of [undefined, {}, { workers: 'x' }, { workers: [audit], other: 1 }, { workers: [audit, audit] }, { workers: [audit, { id: 'x', started_at: T, name: 'y' }] },
    { workers: [{ ...audit, status: 'stuck' }] }, { workers: [{ ...audit, started_at: 'earlier' }] }, { workers: [{ ...audit, link: 'javascript:alert(1)' }] }, { workers: [{ ...audit, path: '/x' }] }, { workers: [{ ...audit, name: 'n'.repeat(61) }] }]) {
    await assert.rejects(f.report(args), { code: -32602 }, JSON.stringify(args))
  }
  assert.deepEqual(await f.live(), [])
})
