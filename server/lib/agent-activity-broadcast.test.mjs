import test from 'node:test'
import assert from 'node:assert/strict'
import { createActivityBroadcast } from './agent-activity-broadcast.mjs'
import { FleetStore } from './fleet-store.mjs'

test('an agent’s activity is sent at once, then before its minute is up, and the last is never lost', () => {
  let time = 0
  const timers = [], sent = []
  const active = createActivityBroadcast(id => sent.push([id, time]), { now: () => time, setTimer: (run, ms) => { timers.push({ run, at: time + ms }) } })
  const until = end => { for (let next; (next = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]);) { timers.splice(timers.indexOf(next), 1); time = next.at; next.run() } time = end }

  active('fleet:a'); active('fleet:b'); active('')
  assert.deepEqual(sent, [['fleet:a', 0], ['fleet:b', 0]])
  for (let i = 1; i <= 20; i++) { until(i * 1000); active('fleet:a') }
  assert.equal(sent.length, 2)
  until(45_000)
  assert.deepEqual(sent.slice(2), [['fleet:a', 45_000]], 'once for all twenty, before the panel would say “1m”')
  until(300_000)
  assert.equal(sent.length, 3, 'and then nothing until it is active again')
  active('fleet:a')
  assert.deepEqual(sent.at(-1), ['fleet:a', 300_000])
  // What goes out late is already old: at 370 s the panel shows 320's, 50 s ago.
  until(320_000); active('fleet:a'); until(345_000)
  assert.deepEqual(sent.at(-1), ['fleet:a', 345_000])
  until(370_000); active('fleet:a')
  assert.deepEqual(sent.at(-1), ['fleet:a', 370_000], 'so newer activity goes at once')
})

test('the roster shows an agent’s activity as soon as it is stored', async t => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  t.after(() => store.close())
  const at = minute => `2026-12-26T12:0${minute}:00.000Z`
  for (const name of ['a', 'b']) await store.upsertAgent({ id: `fleet:${name}`, friendly_name: name, labels: [], registered_at: at(0), last_seen: at(0) })
  const shown = () => Object.fromEntries(store.getAliveAgents().map(agent => [agent.friendly_name, agent.last_active]))
  shown()
  await store.share({ type: 'chat', from: 'fleet:a', to: 'fleet:b', text: 'hello', timestamp: at(5) })
  assert.equal(shown().a, at(5))
  assert.notEqual(shown().b, at(5), 'being written to is not activity')
  await store.share({ type: 'chat', from: 'fleet:a', to: 'fleet:b', text: 'an older one, arriving late', timestamp: at(3) })
  assert.equal(shown().a, at(5))
  assert.equal(store.getAgent('fleet:a').last_active, at(5), 'the same as in the database')
})
