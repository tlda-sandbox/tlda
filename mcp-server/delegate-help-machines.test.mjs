import test from 'node:test'
import assert from 'node:assert/strict'

import { formatSpawnMachinesSummary } from './fleet-tools.mjs'

test('delegate help lists connected machines as spawn choices', () => {
  assert.equal(
    formatSpawnMachinesSummary({ machines: ['air:testing', 'mini:testing'] }),
    'Machines: air:testing, mini:testing',
  )
})

test('delegate help says none connected when the list is empty', () => {
  assert.equal(formatSpawnMachinesSummary({ machines: [] }), 'Machines: (none connected)')
})

test('delegate help distinguishes an unreachable server from an old one', () => {
  assert.equal(
    formatSpawnMachinesSummary({ unknown: 'unreachable' }),
    'Machines: (unknown — server unreachable)',
  )
  assert.equal(
    formatSpawnMachinesSummary({ unknown: 'unreported' }),
    'Machines: (connected daemons not reported by this server build)',
  )
})

test('each place outside the machines is listed with the models it has', () => {
  assert.equal(formatSpawnMachinesSummary({ machines: ['mini:testing'], places: {
    agy: { models: [{ alias: 'neon', options: { effort: { default: 'low', values: { low: {}, high: {} } } } }] },
    google: { models: [{ alias: 'carbon' }, { alias: 'neon' }] },
  } }), 'Machines: mini:testing, agy (neon [effort low|high]), google (carbon, neon)')
})
