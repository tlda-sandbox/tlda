// Who a new agent is for, and that the answer reaches the daemon.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mintPerson } from './mint-person.mjs'
import { normalizeSpawnRelayInput } from './spawn-relay-input.mjs'
import { resolveFreshSpawnAvailabilityModels } from './spawn-availability-models.mjs'

const rows = { 'fleet:person': { id: 'fleet:person', friendly_name: 'person', human: true }, 'fleet:worker': { id: 'fleet:worker', friendly_name: 'worker', human: false } }
const fleetStore = {
  getAgent: async id => rows[id] || null,
  findAgent: async name => Object.values(rows).find(row => row.id === name || row.friendly_name === name) || null,
}
const worker = rows['fleet:worker']

test('a named person wins, a person calling is their own, an agent naming nobody says nothing', async () => {
  assert.equal(await mintPerson({ requested: 'person', caller: worker, fleetStore }), 'fleet:person')
  assert.equal(await mintPerson({ requested: 'fleet:person', caller: worker, fleetStore }), 'fleet:person')
  assert.equal(await mintPerson({ caller: rows['fleet:person'], fleetStore }), 'fleet:person')
  assert.equal(await mintPerson({ caller: worker, fleetStore }), undefined)
})

test('a name that is nobody, or an agent, is refused by name', async () => {
  await assert.rejects(mintPerson({ requested: 'nobody', caller: worker, fleetStore }), /no one named "nobody"/)
  await assert.rejects(mintPerson({ requested: 'worker', caller: worker, fleetStore }), /must be a person; "worker" is the agent fleet:worker/)
  await assert.rejects(mintPerson({ requested: 7, caller: worker, fleetStore }), /must be a person's name/)
})

test('the person is the mint\'s own field, never a model option', () => {
  const input = normalizeSpawnRelayInput({ fresh: true, for: 'person' })
  assert.deepEqual([input.for, input.modelOptions.for], ['person', undefined])
})

test('the seat check and the model list are asked for that person, and owners come back by name', async () => {
  const sent = []
  const ask = more => resolveFreshSpawnAvailabilityModels({
    userId: 'fleet:worker', fleetStore, daemonConnections: new Map(), onDaemonMissing: () => {},
    resolveSpawnMachine: async () => ({ machine_id: 'box', env_name: 't', source: 'x' }),
    sendDaemonEphemeral: async (_machine, op, params) => {
      sent.push([op, op === 'seat-usage' ? params.mint?.for : params.for])
      return { harnesses: { claude: { available: true, accounts: [{ name: 'max' }, { name: 'theirs', ownerIds: ['fleet:person'] }] } } }
    }, ...more,
  })
  await ask({ operation: 'seat-usage', mint: {}, forPerson: 'person' })
  await ask({ userId: 'fleet:person' })
  const reply = await ask({})
  assert.deepEqual(sent, [['seat-usage', 'fleet:person'], ['spawn-availability', 'fleet:person'], ['spawn-availability', undefined]])
  assert.deepEqual(reply.capabilities.harnesses.claude.accounts.map(a => a.owners), [undefined, ['person']])
  assert.match((await ask({ operation: 'seat-usage', mint: {}, forPerson: 'worker' })).error, /^mint\.for must be a person/)
})
