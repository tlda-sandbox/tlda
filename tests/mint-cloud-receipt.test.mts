import assert from 'node:assert/strict'
import test from 'node:test'
import { cloudReceipt } from '../src/fleet/agy-cloud-mint.ts'
import { mintOptionSpecs } from '../src/fleet/mint-input.ts'

test('a cloud launch says what happened even when the panel hides the new agent', () => {
  const row = { machine: 'cloud', name: 'phone-zoom', agentId: 'fleet:a' }
  assert.equal(cloudReceipt({ ...row, status: 'spawning' }, 'fleet:me', []), 'phone-zoom · Starting in the cloud')
  assert.equal(cloudReceipt({ ...row, status: 'completed', assignedName: 'phone-zoom-2' }, 'fleet:me', []), 'phone-zoom-2 · Started')
  assert.equal(cloudReceipt({ ...row, status: 'error', errorMessage: 'refused: no' }, 'fleet:me', []), 'phone-zoom · refused: no')
  assert.equal(cloudReceipt({ ...row, status: 'completed' }, 'fleet:me', [{ id: 'fleet:a' }]), null)
  assert.equal(cloudReceipt({ name: 'local', machine: 'air:testing', status: 'spawning' }, 'fleet:me', []), null)
})

test('cloud is offered when it is the only machine', () => {
  assert.deepEqual(mintOptionSpecs({ machines: ['cloud'], defaultMachine: null }).machine.values, { cloud: {} })
  assert.equal(mintOptionSpecs({ machines: ['mini:testing'] }).machine, undefined)
})
