import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import YAML from 'yaml'
import {
  validateDaemonConfigTopLevel,
  validateDaemonPeerGrants,
  validateProjectDaemonOverrideTopLevel,
} from '../shared/daemon-config-schema.mjs'
import {
  PermissionLedger,
  PermissionLedgerError,
  applyDaemonGrants,
  readDaemonConfig,
  resolvePeerPermissionGrant,
  resolveSpawnerGrant,
  validateDaemonConfig,
  withDaemonModelAliases,
} from './permission-ledger.mjs'
import {
  compilePermissionGrant,
  permissionGrantProfileName,
  resolveSpawnGrant,
} from '../server/lib/permission-grants.mjs'
import { createAgentLauncher } from './agent-launch.mjs'

function sampleDaemonConfig({ peerGrants, grants } = {}) {
  return {
    regions: {
      cwd: ['cwd'],
      temp: ['/tmp', '/tmp/**'],
      work: ['~/work/**'],
      apps: ['~/work/tlda/**'],
      secrets: ['~/.ssh/id_*'],
    },
    profiles: {
      readonly: {
        read: { allow: ['cwd', 'temp'], deny: ['secrets'] },
        write: { allow: [], deny: ['secrets'] },
      },
      wd: {
        read: { allow: ['cwd', 'temp'], deny: ['secrets'] },
        write: { allow: ['cwd', 'temp'], deny: ['secrets'] },
      },
      math: {
        read: { allow: ['work', 'temp'], deny: ['secrets'] },
        write: { allow: ['work', 'temp'], deny: ['apps', 'secrets'] },
      },
      'app-dev': {
        read: { allow: ['work', 'apps', 'temp'], deny: ['secrets'] },
        write: { allow: ['apps', 'temp'], deny: ['secrets'] },
      },
      ops: {
        read: { allow: ['work', 'apps', 'cwd', 'temp'], deny: ['secrets'] },
        write: { allow: ['work', 'apps', 'cwd', 'temp'], deny: ['secrets'] },
      },
    },
    models: {
      default: 'sonnet',
      values: {
        sonnet: { id: 'claude-sonnet-5', harness: { kind: 'claude' } },
        capped: { id: 'claude-capped-1', harness: { kind: 'claude' }, cap: 'math' },
      },
    },
    default: 'wd',
    ...(grants !== undefined ? { grants } : {}),
    ...(peerGrants !== undefined ? { peerGrants } : {}),
  }
}

function makeTempLedger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-peer-grants-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const ledger = new PermissionLedger(path.join(dir, 'fleet-daemon.db'))
  t.after(async () => { await ledger.close() })
  return { dir, ledger }
}

test('daemon config schema accepts valid peerGrants and rejects invalid shapes and project overrides', () => {
  const valid = sampleDaemonConfig({
    peerGrants: {
      'peer-box:testing': {
        ops: 'ops',
        'app-dev': 'app-dev',
        math: 'math',
        wd: 'wd',
      },
    },
  })
  assert.doesNotThrow(() => validateDaemonConfig(valid))
  assert.doesNotThrow(() => validateDaemonConfigTopLevel(valid))

  // Project overrides MUST reject peerGrants (daemon-level only).
  assert.throws(
    () => validateProjectDaemonOverrideTopLevel({ peerGrants: { 'peer-box:testing': { ops: 'ops' } } }),
    /unknown key\(s\): peerGrants/,
  )

  // Non-object top-level peerGrants.
  for (const bad of [null, [], 'ops', 42, true]) {
    assert.throws(() => validateDaemonPeerGrants(bad, valid.profiles), /"peerGrants" must be an object/)
  }

  // Empty or untrimmed daemon ID key.
  for (const badKey of ['', '   ', ' peer-box:testing ']) {
    assert.throws(() => validateDaemonPeerGrants({ [badKey]: { ops: 'ops' } }, valid.profiles), /daemon ID keys/)
  }

  // Non-object daemon map entry.
  for (const badMap of [null, [], 'ops', 123]) {
    assert.throws(() => validateDaemonPeerGrants({ 'peer-box:testing': badMap }, valid.profiles), /peerGrants\.peer-box:testing/)
  }

  // Empty or untrimmed source profile key.
  for (const badProfile of ['', '  ', ' ops ']) {
    assert.throws(() => validateDaemonPeerGrants({ 'peer-box:testing': { [badProfile]: 'ops' } }, valid.profiles), /source profile keys/)
  }

  // Non-string or blank target profile value.
  for (const badTarget of [null, '', '   ', ['ops'], { profile: 'ops' }, 7]) {
    assert.throws(() => validateDaemonPeerGrants({ 'peer-box:testing': { ops: badTarget } }, valid.profiles), /nonempty local profile string/)
  }

  // Unknown local target profile fails closed.
  assert.throws(
    () => validateDaemonConfig(sampleDaemonConfig({ peerGrants: { 'peer-box:testing': { ops: 'nonexistent' } } })),
    /unknown local profile "nonexistent"/,
  )

  // peerGrants without any local profiles defined fails closed.
  assert.throws(
    () => validateDaemonConfigTopLevel({ peerGrants: { 'peer-box:testing': { ops: 'ops' } } }),
    /unknown local profile "ops"/,
  )

  // Shipped example daemon-fenced.yaml validates cleanly with placeholder peerGrants.
  const examplePath = path.resolve(import.meta.dirname, '..', 'config', 'examples', 'daemon-fenced.yaml')
  const parsedExample = YAML.parse(fs.readFileSync(examplePath, 'utf8'))
  assert.doesNotThrow(() => validateDaemonConfig(parsedExample))
  assert.ok(parsedExample.peerGrants?.['peer-box:prod'], 'example config demonstrates placeholder peerGrants')
})

test('local ledger always takes precedence over peerGrants, and same-daemon self-entry is refused', (t) => {
  const { ledger } = makeTempLedger(t)
  const daemonConfig = sampleDaemonConfig({
    grants: { 'fleet:local-human': 'ops' },
    peerGrants: {
      'box-b:testing': { ops: 'wd', math: 'math' },
      'box-a:testing': { ops: 'ops' },
    },
  })
  applyDaemonGrants(ledger, daemonConfig)
  ledger.setSync('fleet:local-agent', { permissionGrant: 'wd', source: 'spawn' })
  const spawnConfig = withDaemonModelAliases({}, daemonConfig)

  // Local ledger entry wins even if requester carries a broader peer permissionGrant.
  const localWin = resolveSpawnerGrant({
    permissionLedger: ledger,
    requester: { id: 'fleet:local-agent', daemonId: 'box-a:testing', permissionGrant: 'ops' },
    localDaemonKey: 'box-b:testing',
    daemonConfig,
    spawnConfig,
  })
  assert.equal(localWin.permissionGrant, 'wd')

  // Local human from daemon.yaml grants wins identically.
  const humanWin = resolveSpawnerGrant({
    permissionLedger: ledger,
    requester: { id: 'fleet:local-human', human: true },
    localDaemonKey: 'box-b:testing',
    daemonConfig,
    spawnConfig,
  })
  assert.equal(humanWin.permissionGrant, 'ops')

  // Missing local ledger entry on the SAME daemon MUST refuse even if peerGrants names localDaemonKey.
  assert.throws(
    () => resolveSpawnerGrant({
      permissionLedger: ledger,
      requester: { id: 'fleet:missing-local', daemonId: 'box-b:testing', permissionGrant: 'ops' },
      localDaemonKey: 'box-b:testing',
      daemonConfig,
      spawnConfig,
    }),
    (err) => err instanceof PermissionLedgerError
      && err.code === 'SPAWN_PERMISSION_SELF_PEER_REFUSED'
      && /box-b:testing/.test(err.message),
  )
})

test('peerGrants maps single profiles, downgrades, multi-target intersections, and collapsed intersections', (t) => {
  const { ledger } = makeTempLedger(t)
  const daemonConfig = sampleDaemonConfig({
    peerGrants: {
      'box-a:testing': {
        ops: 'math', // intentional downgrade on destination box
        'app-dev': 'app-dev',
        math: 'math',
        wd: 'wd',
      },
    },
  })
  const spawnConfig = withDaemonModelAliases({}, daemonConfig)

  // Single-profile downgrade mapping: ops -> math.
  const downgraded = resolveSpawnerGrant({
    permissionLedger: ledger,
    requester: { id: 'fleet:remote-ops', daemonId: 'box-a:testing', permissionGrant: 'ops' },
    localDaemonKey: 'box-b:testing',
    daemonConfig,
    spawnConfig,
  })
  assert.equal(downgraded.permissionGrant, 'math')
  assert.equal(downgraded.source, 'peerGrants:box-a:testing')

  // Multi-target structured intersection preserves intersection of mapped local profiles.
  const multi = resolveSpawnerGrant({
    permissionLedger: ledger,
    requester: {
      id: 'fleet:remote-inter',
      daemonId: 'box-a:testing',
      permissionGrant: { type: 'permission-intersection', profiles: ['app-dev', 'math'] },
    },
    localDaemonKey: 'box-b:testing',
    daemonConfig,
    spawnConfig,
  })
  assert.deepEqual(multi.permissionGrant, { type: 'permission-intersection', profiles: ['app-dev', 'math'] })

  // Intersection whose operands collapse to one unique local profile becomes a single profile string.
  const collapsed = resolveSpawnerGrant({
    permissionLedger: ledger,
    requester: {
      id: 'fleet:remote-collapse',
      daemonId: 'box-a:testing',
      permissionGrant: { type: 'permission-intersection', profiles: ['ops', 'math'] },
    },
    localDaemonKey: 'box-b:testing',
    daemonConfig,
    spawnConfig,
  })
  assert.equal(collapsed.permissionGrant, 'math')
})

test('peerGrants fails closed on unmapped peer daemon, unmapped profile, partial intersection, or malformed grant', () => {
  const daemonConfig = sampleDaemonConfig({
    peerGrants: {
      'box-a:testing': {
        math: 'math',
        wd: 'wd',
      },
    },
  })
  const localProfiles = withDaemonModelAliases({}, daemonConfig).permissionProfiles

  // Unmapped peer daemon names requester, peer daemon, and local daemon.
  assert.throws(
    () => resolvePeerPermissionGrant({
      requester: { id: 'fleet:r1', daemonId: 'box-z:prod', permissionGrant: 'math' },
      localDaemonKey: 'box-b:testing',
      peerGrants: daemonConfig.peerGrants,
      localProfiles,
    }),
    (err) => err instanceof PermissionLedgerError
      && err.code === 'SPAWN_PERMISSION_PEER_DAEMON_UNMAPPED'
      && /fleet:r1/.test(err.message)
      && /box-z:prod/.test(err.message)
      && /box-b:testing/.test(err.message),
  )

  // Unmapped source profile.
  assert.throws(
    () => resolvePeerPermissionGrant({
      requester: { id: 'fleet:r2', daemonId: 'box-a:testing', permissionGrant: 'ops' },
      localDaemonKey: 'box-b:testing',
      peerGrants: daemonConfig.peerGrants,
      localProfiles,
    }),
    (err) => err instanceof PermissionLedgerError
      && err.code === 'SPAWN_PERMISSION_PEER_PROFILE_UNMAPPED'
      && /ops/.test(err.message)
      && /box-a:testing/.test(err.message),
  )

  // Intersection with one mapped + one unmapped operand MUST refuse.
  assert.throws(
    () => resolvePeerPermissionGrant({
      requester: {
        id: 'fleet:r3',
        daemonId: 'box-a:testing',
        permissionGrant: { type: 'permission-intersection', profiles: ['math', 'ops'] },
      },
      localDaemonKey: 'box-b:testing',
      peerGrants: daemonConfig.peerGrants,
      localProfiles,
    }),
    (err) => err instanceof PermissionLedgerError && err.code === 'SPAWN_PERMISSION_PEER_PROFILE_UNMAPPED',
  )

  // Invalid grant shapes fail closed.
  for (const badGrant of [
    null,
    undefined,
    '',
    '   ',
    ['math'],
    { type: 'permission-intersection', profiles: ['math'] },
    { type: 'permission-intersection', profiles: ['math', 'math'] },
    { type: 'permission-intersection', profiles: ['math', ''] },
    { type: 'other', profiles: ['math', 'wd'] },
    123,
  ]) {
    assert.throws(
      () => resolvePeerPermissionGrant({
        requester: { id: 'fleet:r4', daemonId: 'box-a:testing', permissionGrant: badGrant },
        localDaemonKey: 'box-b:testing',
        peerGrants: daemonConfig.peerGrants,
        localProfiles,
      }),
      (err) => err instanceof PermissionLedgerError && err.code === 'SPAWN_PERMISSION_PEER_GRANT_INVALID',
    )
  }
})

test('cross-box mapped peer grant clamps cleanly through resolveSpawnGrant and persists on destination launcher', async (t) => {
  const { dir, ledger } = makeTempLedger(t)
  const daemonConfig = sampleDaemonConfig({
    peerGrants: {
      'box-a:testing': {
        ops: 'math', // peer ops maps to local math on box-b
        'app-dev': 'app-dev',
      },
    },
  })
  const spawnConfig = withDaemonModelAliases({}, daemonConfig)
  const cwd = path.join(dir, 'repo')
  fs.mkdirSync(cwd, { recursive: true })

  // 1. Direct resolveSpawnGrant clamping: remote ops (mapped to math) asks for app-dev -> clamped to intersection(app-dev, math).
  const spawnerGrant = resolveSpawnerGrant({
    permissionLedger: ledger,
    requester: { id: 'fleet:remote-ops', daemonId: 'box-a:testing', permissionGrant: 'ops' },
    localDaemonKey: 'box-b:testing',
    daemonConfig,
    spawnConfig,
  })
  const grant = resolveSpawnGrant({
    permissionRequest: 'app-dev',
    spawnerPermissionSet: compilePermissionGrant(spawnConfig, spawnerGrant.permissionGrant, { cwd }),
    spawnerPermissionProfile: permissionGrantProfileName(spawnerGrant.permissionGrant),
    spawnerPermissionGrant: spawnerGrant.permissionGrant,
    model: 'claude-sonnet-5',
    kind: 'claude',
    modelCap: null,
    config: spawnConfig,
    cwd,
  })
  assert.deepEqual(grant.permissionGrant, { type: 'permission-intersection', profiles: ['app-dev', 'math'] })

  // 2. Model cap intersects with mapped peer grant: remote app-dev asks for app-dev on a math-capped model -> intersection.
  const appDevSpawner = resolveSpawnerGrant({
    permissionLedger: ledger,
    requester: { id: 'fleet:remote-app', daemonId: 'box-a:testing', permissionGrant: 'app-dev' },
    localDaemonKey: 'box-b:testing',
    daemonConfig,
    spawnConfig,
  })
  const modelCapped = resolveSpawnGrant({
    permissionRequest: 'app-dev',
    spawnerPermissionSet: compilePermissionGrant(spawnConfig, appDevSpawner.permissionGrant, { cwd }),
    spawnerPermissionProfile: permissionGrantProfileName(appDevSpawner.permissionGrant),
    spawnerPermissionGrant: appDevSpawner.permissionGrant,
    model: 'claude-capped-1',
    kind: 'claude',
    modelCap: 'math',
    config: spawnConfig,
    cwd,
  })
  assert.deepEqual(modelCapped.permissionGrant, { type: 'permission-intersection', profiles: ['app-dev', 'math'] })

  // 3. End-to-end createAgentLauncher path resolves peer grant and persists child grant in destination ledger.
  fs.mkdirSync(path.join(dir, 'claude'))
  fs.writeFileSync(path.join(dir, 'claude', 'CLAUDE.md'), 'Test project instructions')
  const launchedCalls = []
  const launcher = createAgentLauncher({
    activeEnvName: 'testing',
    configDir: dir,
    loadDaemonLaunchConfig: () => ({}),
    loadDaemonConfigForCwd: () => ({ ...daemonConfig, agentConfigDir: dir }),
    log: { info() {}, warn() {} },
    machineId: 'box-b',
    permissionLedger: ledger,
    sendMsg: () => true,
    getProjects: () => [],
    tmux: () => '',
    startupFailureProbeMs: 0,
    liveSessionIdentityTimeoutMs: 500,
    liveIdentityResolvers: {
      claude: async () => ({
        sessionId: '11111111-2222-4333-8444-555555555555',
        jsonlPath: path.join(dir, 's.jsonl'),
      }),
    },
    bindAgentRouteImpl: async () => ({ bound: true }),
    spawnImpl: async (opts) => {
      launchedCalls.push(opts)
      return {
        fleetId: opts.agentId,
        tmuxSession: `fleet-${opts.name}`,
        harness: opts.kind,
        model: opts.model,
        alreadyAlive: false,
      }
    },
  })

  const ok = await launcher.handlers.spawn({
    name: 'cross-box-child',
    model: 'sonnet',
    cwd,
    permissionRequest: 'math',
    requester: {
      id: 'fleet:remote-ops',
      name: 'remote-ops',
      human: false,
      daemonId: 'box-a:testing',
      permissionGrant: 'ops',
    },
  })
  assert.equal(ok.ok, true, ok.error)
  assert.equal(launchedCalls.length, 1)
  assert.equal(launchedCalls[0].permissionGrant, 'math')
  const persisted = ledger.get(launchedCalls[0].agentId)
  assert.equal(persisted?.permissionGrant, 'math')

  // Unmapped peer daemon through launcher refuses cleanly before spawnImpl runs.
  const refused = await launcher.handlers.spawn({
    name: 'cross-box-refused',
    model: 'sonnet',
    cwd,
    permissionRequest: 'math',
    requester: {
      id: 'fleet:remote-unknown',
      name: 'remote-unknown',
      human: false,
      daemonId: 'untrusted-box:testing',
      permissionGrant: 'ops',
    },
  })
  assert.equal(refused.ok, false)
  assert.match(refused.error, /untrusted-box:testing/)
  assert.equal(launchedCalls.length, 1)
})

test('readDaemonConfig loads and validates peerGrants from YAML on disk', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-peer-yaml-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cfgPath = path.join(dir, 'daemon.yaml')
  fs.writeFileSync(cfgPath, YAML.stringify(sampleDaemonConfig({
    peerGrants: { 'peer-box:testing': { ops: 'ops', wd: 'wd' } },
  })))
  const loaded = readDaemonConfig(cfgPath)
  assert.deepEqual(loaded.peerGrants, { 'peer-box:testing': { ops: 'ops', wd: 'wd' } })

  const badPath = path.join(dir, 'bad-daemon.yaml')
  fs.writeFileSync(badPath, YAML.stringify(sampleDaemonConfig({
    peerGrants: { 'peer-box:testing': { ops: 'does-not-exist' } },
  })))
  assert.throws(() => readDaemonConfig(badPath), /unknown local profile "does-not-exist"/)
})
