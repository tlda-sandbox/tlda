import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { agyJoinSettings, agyMcpConfigDir, joinAgyFleet, readWorkspaceId } from './join.mjs'

const workspaceId = '27231bde-31e8-44e9-990e-c63878911a83'
const environment = { TLDA_FLEET_SERVER: 'https://fleet.example.ts.net', TLDA_CLOUD_MACHINE: 'agy-cloud' }

test('AGY joins testing from the workspace ID and the project Environment', () => {
  assert.deepEqual(agyJoinSettings(environment, workspaceId.toUpperCase()), {
    sessionId: workspaceId, server: environment.TLDA_FLEET_SERVER,
    machine: environment.TLDA_CLOUD_MACHINE, envName: 'testing',
  })
  assert.throws(() => agyJoinSettings(environment, undefined), /workspace ID must be a UUID/)
  for (const origin of ['https://example.com', 'http://127.0.0.1:1055', 'https://fleet.example.ts.net:8443']) {
    assert.throws(() => agyJoinSettings({ ...environment, TLDA_FLEET_SERVER: origin }, workspaceId), /HTTPS tailnet origin on port 443/)
  }
})

test('resume reuses a private workspace ID and a fresh workspace gets its own ID', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-agy-workspace-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = join(root, 'first')
  const id = readWorkspaceId(first)
  assert.equal(readWorkspaceId(first), id)
  assert.notEqual(readWorkspaceId(join(root, 'second')), id)
  assert.equal(agyJoinSettings(environment, id).sessionId, id)
})

test('a reserved first login initializes the workspace without changing any existing identity', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-agy-reservation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const reserved = join(root, 'reserved')
  assert.throws(() => readWorkspaceId(reserved, workspaceId.toUpperCase()), /lowercase UUID/)
  assert.equal(readWorkspaceId(reserved, workspaceId), workspaceId)
  assert.equal(readWorkspaceId(reserved), workspaceId)
  const web = join(root, 'web')
  const webId = readWorkspaceId(web)
  assert.throws(() => readWorkspaceId(web, workspaceId), /differs from the Fleet reservation/)
  assert.equal(readWorkspaceId(web), webId)
})

test('AGY MCP reuses the same private state and refuses a different route', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-agy-config-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settings = agyJoinSettings(environment, workspaceId)
  const dir = agyMcpConfigDir(root, settings)
  const outbox = join(dir, 'mcp-fleet-transport-test.sqlite')
  writeFileSync(outbox, 'pending operation')
  assert.equal(agyMcpConfigDir(root, settings), dir)
  assert.equal(readFileSync(outbox, 'utf8'), 'pending operation')
  assert.throws(() => agyMcpConfigDir(root, { ...settings, machine: 'another-agy' }), /differs from the AGY project Environment/)
  assert.throws(() => agyMcpConfigDir(root, { ...settings, server: 'https://other.example.ts.net' }), /differs from the AGY project Environment/)
  const otherSession = '27231bde-31e8-44e9-990e-c63878911a84'
  assert.notEqual(agyMcpConfigDir(root, { ...settings, sessionId: otherSession }), dir)
})

test('AGY reserves only a provider-confirmed new session and returns the same id on rejoin', async () => {
  let joined = false
  let mints = 0
  const register = {
    async wsCloudIdentity(sessionId, machine, options) {
      assert.equal(sessionId, workspaceId)
      assert.equal(machine, environment.TLDA_CLOUD_MACHINE)
      assert.deepEqual(options, { api: environment.TLDA_FLEET_SERVER, expectedProvider: 'agy' })
      return { fleetId: 'fleet:agy-test', joined }
    },
    async wsMintShell(options) {
      mints++
      assert.deepEqual(options, {
        fleetId: 'fleet:agy-test', name: 'agy-78911a83', kind: 'agy', machineId: environment.TLDA_CLOUD_MACHINE,
        envName: 'testing', api: environment.TLDA_FLEET_SERVER,
        metadata: { cloud_session_id: workspaceId, cloud_machine: environment.TLDA_CLOUD_MACHINE },
      })
      return { ok: true, server_agent_id: options.fleetId }
    },
  }
  const settings = agyJoinSettings(environment, workspaceId)
  assert.equal(await joinAgyFleet(settings, register), 'fleet:agy-test')
  joined = true
  assert.equal(await joinAgyFleet(settings, register), 'fleet:agy-test')
  assert.equal(mints, 1)

  await assert.rejects(joinAgyFleet(settings, {
    ...register, wsCloudIdentity: async () => { throw new Error('provider not confirmed') },
  }), /provider not confirmed/)
  assert.equal(mints, 1)
})
