import test from 'node:test'
import assert from 'node:assert/strict'
import { matchesFleetFilter } from './filter-semantics.mjs'

const agent = (id, name, extra = {}) => ({
  id: `fleet:${id}`, friendly_name: name, labels: [], runtime_status: { kind: 'ai', status: 'awake' }, ...extra,
})
const message = { type: 'chat', from: 'fleet:a', recipients: ['fleet:b'] }

test('filtering many messages searches the roster once per participant', () => {
  const agents = [agent('a', 'ada'), agent('b', 'bea'), agent('c', 'cal', { parent_agent_id: 'fleet:b' })]
  let searches = 0
  agents.find = function (...args) { searches++; return Array.prototype.find.apply(this, args) }
  const context = { agents, humanId: 'fleet:me', humanName: 'me' }
  for (let i = 0; i < 200; i++) {
    assert.equal(matchesFleetFilter([[['from', 'ada'], ['team-to', 'fleet:b']]], message, context), true)
    assert.equal(matchesFleetFilter([[['dm', 'cal']]], message, context), false)
  }
  assert.ok(searches <= 4, `the roster was searched ${searches} times for two participants`)
})

test('a replaced roster is matched by its new names and labels', () => {
  const named = name => [['to', name]]
  const before = [agent('a', 'ada'), agent('b', 'bea')]
  const after = [before[0], agent('b', 'bob', { labels: ['readers'] })]
  assert.equal(matchesFleetFilter([named('bea')], message, { agents: before }), true)
  assert.equal(matchesFleetFilter([named('bea')], message, { agents: after }), false)
  assert.equal(matchesFleetFilter([named('bob')], message, { agents: after }), true)
  assert.equal(matchesFleetFilter([named('readers')], message, { agents: after }), true)
  assert.equal(matchesFleetFilter([named('bob')], message, { agents: [before[0]] }), false)
})

test('the viewer is matched by the name they have now, on or off the roster', () => {
  const agents = [agent('a', 'ada')]
  const toViewer = { type: 'chat', from: 'fleet:a', recipients: ['fleet:me'] }
  const is = (name, humanId, humanName) =>
    matchesFleetFilter([[['to', name]]], toViewer, { agents, humanId, humanName })
  assert.equal(is('first', null, null), false)
  assert.equal(is('first', 'fleet:me', 'first'), true)
  assert.equal(is('second', 'fleet:me', 'second'), true)
  assert.equal(is('first', 'fleet:me', 'second'), false)
})
