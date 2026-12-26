import assert from 'node:assert/strict'
import test from 'node:test'

import { FleetStore } from './fleet-store.mjs'
import { resolveTimerParticipants, timerAddress, timerAddressLookup } from './timer-routing.mjs'

test('timer participants resolve friendly names through an async store client', async () => {
  const agents = new Map([
    ['chief', { id: 'fleet:chief' }],
    ['app-tester', { id: 'fleet:app-tester' }],
  ])
  const resolved = await resolveTimerParticipants({
    agent: 'chief',
    toAgent: 'app-tester',
    findAgent: async key => agents.get(key) || null,
    fallbackOwner: 'fleet:skip',
  })
  assert.deepEqual(resolved, {
    from: 'fleet:chief',
    to: 'fleet:app-tester',
  })
})

const agents = new Map([
  ['setter', { id: 'fleet:setter' }],
  ['old-seat', { id: 'fleet:old', dead: true }],
])
const holders = { 'on-call': ['fleet:ops'], awake: ['a', 'b', 'c', 'd', 'e', 'f'] }
const to = toAgent => resolveTimerParticipants({
  agent: 'setter', toAgent, findAgent: async key => agents.get(key) || null, holdersOf: async address => holders[address] || [], fallbackOwner: 'fleet:skip',
})

test('a label is kept as an address, with whoever holds it now', async () => {
  assert.deepEqual(await to('on-call'), { from: 'fleet:setter', to: ['fleet:ops'], address: 'on-call' })
})

test('`me` is whoever sets the timer, and a dead agent keeps its own', async () => {
  assert.deepEqual(await to('me'), { from: 'fleet:setter', to: 'fleet:setter' })
  assert.deepEqual(await to('old-seat'), { from: 'fleet:setter', to: 'fleet:old' })
})

test('a timer that would reach nobody, or a crowd, is refused', async () => {
  assert.equal((await to('nobody-has-this')).error, 'No recipients matched: "nobody-has-this"')
  assert.match((await to('awake')).error, /reaches 6 agents; a timer can reach at most 5/)
})

test('older timers have the words themselves as their recipient', () => {
  assert.equal(timerAddress({ recipients: ['on-call'], metadata: {} }), 'on-call')
  assert.equal(timerAddress({ to: 'fleet:ops', metadata: {} }), null)
  assert.equal(timerAddress({ to: 'fleet:ops', metadata: { to_address: 'on-call' } }), 'on-call')
})

test('an address is looked up in the real store, and never means a dead agent', async t => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  t.after(() => store.close())
  const now = new Date().toISOString()
  const agent = (name, labels = []) => store.upsertAgent({ id: `fleet:${name}`, friendly_name: name, labels, registered_at: now, last_seen: now })
  for (const name of ['setter', 'old-seat', 'night-shift']) await agent(name)
  for (const name of ['old-seat', 'night-shift']) await store.markDead(`fleet:${name}`)
  const holdersOf = timerAddressLookup({ store, ownerId: 'fleet:owner', ownerName: 'owner' })
  const set = toAgent => resolveTimerParticipants({ agent: 'setter', toAgent, findAgent: store.findAgent.bind(store), holdersOf, fallbackOwner: 'fleet:owner' })

  // The store's own answer for these is the dead agent of that name.
  assert.deepEqual(await holdersOf('old-seat'), [])
  assert.deepEqual(await set('old-seat'), { from: 'fleet:setter', to: 'fleet:old-seat' }, 'one agent, not an address')

  // A label somebody dead once had for a name.
  await agent('holder', ['night-shift'])
  assert.deepEqual(await holdersOf('night-shift'), ['fleet:holder'])
  assert.deepEqual(await set('night-shift'), { from: 'fleet:setter', to: ['fleet:holder'], address: 'night-shift' })
  store.mutateAgentLabels('fleet:holder', 'remove', 'night-shift')
  assert.deepEqual(await holdersOf('night-shift'), [], 'vacant again')

  assert.deepEqual(await holdersOf('owner'), ['fleet:owner'])
  assert.deepEqual(await holdersOf('  '), [])
  for (const blank of ['', '   ', undefined]) assert.deepEqual(await set(blank), { from: 'fleet:setter', to: 'fleet:setter' }, JSON.stringify(blank))
  assert.deepEqual(await set(' setter '), { from: 'fleet:setter', to: 'fleet:setter' })
})
