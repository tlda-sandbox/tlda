import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveTimerParticipants, timerAddress } from './timer-routing.mjs'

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
