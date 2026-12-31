// Mail to a name an agent was renamed away from still reaches that agent.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseFilter } from '../../shared/fleet-labels.mjs'
import { FleetStore } from './fleet-store.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-renamed-address-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const add = (id, friendly_name) => store.upsertAgent({ id, friendly_name, registered_at: new Date().toISOString(), metadata: {} })
  const to = name => store.resolveChatRecipients(parseFilter(name), { from: 'fleet:sender', filter: name })
  return { store, add, to }
}

test('an old name reaches the agent under its new one', async t => {
  const { store, add, to } = fixture(t)
  add('fleet:a', 'old-name')
  await store.renameAgentFriendlyName('fleet:a', 'mid-name')
  await store.renameAgentFriendlyName('fleet:a', 'new-name')
  for (const name of ['old-name', 'mid-name', 'new-name']) {
    assert.equal(store.findAgent(name)?.id, 'fleet:a', name)
    assert.deepEqual(to(name), ['fleet:a'], name)
  }
  assert.deepEqual(to('never-a-name'), [])
})

test('a new holder of the name gets the mail', async t => {
  const { store, add, to } = fixture(t)
  add('fleet:a', 'chief')
  await store.renameAgentFriendlyName('fleet:a', 'former-chief')
  add('fleet:b', 'chief')
  assert.deepEqual(to('chief'), ['fleet:b'])
})

test('nothing is forwarded past a retired agent, or to someone who had the name before it', async t => {
  const { store, add } = fixture(t)
  add('fleet:a', 'helper')
  await store.renameAgentFriendlyName('fleet:a', 'moved-on')
  add('fleet:b', 'helper')
  store.markDead('fleet:b')
  assert.equal(store.findAgent('helper')?.id, 'fleet:b', 'the last holder is retired, so the sender is told so')
  add('fleet:c', 'other')
  await store.renameAgentFriendlyName('fleet:c', 'other-2')
  store.markDead('fleet:c')
  assert.equal(store.findAgent('other'), null)
})
