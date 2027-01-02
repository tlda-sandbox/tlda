import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createFleetOperationTransport } from '../shared/fleet-operation-transport.mjs'
import { mintOutcome } from '../src/fleet/mint-outcome.ts'
import { mintOptionSpecs } from '../src/fleet/mint-input.ts'
import { everyModel, machinesWith } from '../src/fleet/model-machines.ts'

const row = (alias: string, more = {}) => ({ alias, kind: null, options: {}, ...more })
test('a model offers only the machines that have it, and every model is listed once', () => {
  const machines = ['air', 'mini', 'agy', 'google']
  const by = new Map([['air', [row('opus'), row('neon', { level: 1 })]], ['mini', [row('neon', { level: 2 }), row('opus')]], ['agy', [row('neon')]], ['google', [row('neon'), row('carbon')]]])
  assert.deepEqual(machinesWith('neon', machines, by), machines)
  assert.deepEqual(machinesWith('opus', machines, by), ['air', 'mini'])
  assert.deepEqual(machinesWith('carbon', machines, by), ['google'])
  assert.deepEqual(everyModel(by, 'mini').map(model => [model.alias, model.level]), [['neon', 2], ['opus', undefined], ['carbon', undefined]], 'as the usual machine lists it')
})

test('an uncertain Gemini launch is never reported as started', () => {
  const ids = { agent_id: 'fleet:a', mailbox_id: 'm' }
  assert.equal(mintOutcome({ ok: true, status: 'pending', pending: true, ...ids }).status, 'spawning')
  for (const status of ['indeterminate', 'unknown', 'expired']) assert.equal(mintOutcome({ ok: true, status, ...ids }).status, 'unconfirmed')
  assert.equal(mintOutcome({ ok: true, status: 'failed', error: 'account-mismatch', ...ids }).errorMessage, 'account-mismatch')
})

test('cloud is offered when it is the only machine', () => {
  assert.deepEqual(mintOptionSpecs({ machines: ['cloud'], defaultMachine: null }).machine.values, { cloud: {} })
  assert.equal(mintOptionSpecs({ machines: ['mini:testing'] }).machine, undefined)
})

test('the browser launches in the cloud once, on the current person\'s own socket, with no outbox', async () => {
  const source = readFileSync(new URL('../src/fleet/fleet-data.mjs', import.meta.url), 'utf8')
  const writes = source.slice(source.indexOf('export function spawnAgent('), source.indexOf('export function renameAgent('))
  const calls: any[] = []
  const humanId = 'fleet:reader'
  const transport = createFleetOperationTransport({ resolveSender: () => humanId, sendDurable: (...args) => calls.push(args),
    sendEphemeral: async (...args) => { calls.push(args); throw new Error('lost reply') } })
  const bind = new Function('browserFleetTransport', '_humanId', '_socketHumanId', '_ws', 'WS_REQUEST_IDLE_MS',
    writes.replaceAll('export ', '') + '\nreturn { launchCloudAgent }')
  const socket = { readyState: 1 }
  const request = { machine: 'agy', name: 'marmalade', model: 'neon', effort: 'high', seat: 'author.two' }
  await assert.rejects(bind(transport, humanId, null, socket, 45000).launchCloudAgent(humanId, request))
  const { launchCloudAgent } = bind(transport, humanId, humanId, socket, 45000)
  await assert.rejects(launchCloudAgent('fleet:another', request))
  socket.readyState = 3
  await assert.rejects(launchCloudAgent(humanId, request))
  assert.equal(calls.length, 0)
  socket.readyState = 1
  await assert.rejects(launchCloudAgent(humanId, request), /lost reply/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'cloud-launch')
  assert.deepEqual(calls[0][1], { machine: { name: 'agy', account: 'author.two' }, name: 'marmalade', model: 'neon', effort: 'high' })
  assert.equal(calls[0][2].mode, 'ephemeral')
})
