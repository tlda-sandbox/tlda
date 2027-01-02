import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { MintStore } from '../daemon/mint-store.mjs'
import { createPermissionLedger } from '../agent-launch/permission-ledger.mjs'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'
import { assertWakePermissionChangeAllowed } from '../daemon/wake-permission-profile.mjs'
import { createRestart } from '../daemon/restart-core.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function makeFixture({ serverUrl = 'http://127.0.0.1:9', withLocalMint = true, initialGrant = 'math', tmuxSession = 'fleet-proof-abc12345' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-perm-'))
  const home = join(root, 'h')
  const config = join(home, '.config', 'tlda')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'server.yaml'), '')
  writeFileSync(join(config, 'daemon.yaml'), `machineId: mini
environments:
  default: testing
  values:
    testing:
      database: ${serverUrl}
      store: ${serverUrl}
      licenseKey: ""
regions:
  machine: ["**"]
  work: ["~/work/**"]
profiles:
  math:
    read: { allow: [work], deny: [] }
    write: { allow: [work], deny: [] }
  app-dev:
    read: { allow: [machine], deny: [] }
    write: { allow: [machine], deny: [] }
grants:
  localhost: app-dev
models:
  default: gpt
  values:
    gpt:
      id: gpt-5.5
      harness:
        kind: codex
        required: []
        preferences: []
        controls: true
default: math
`)

  const ledger = createPermissionLedger(join(config, 'fleet-daemon.db'))
  ledger.setSync('fleet:proof', { permissionGrant: initialGrant, source: 'test-seed' })
  ledger.close()

  if (withLocalMint) {
    const mintStore = new MintStore(join(config, 'daemon-mints.sqlite'), { defaultEnvName: 'testing' })
    mintStore.ensure('mint-proof-1')
    mintStore.setFact('mint-proof-1', 'fleet_id', 'fleet:proof')
    mintStore.setFact('mint-proof-1', 'friendly_name', 'proof')
    mintStore.setFact('mint-proof-1', 'env_name', 'testing')
    mintStore.setFact('mint-proof-1', 'launch_recipe', { cwd: '/tmp/proof-cwd', permissionGrant: initialGrant })
    mintStore.setFact('mint-proof-1', 'process_state', {
      tmux_session: tmuxSession,
      permission_grant: initialGrant,
      daemon_key: 'mini:testing',
    })
    mintStore.close()
  }

  return { root, home, config, socketPath: daemonLifecycleSocketPath(config, 'testing') }
}

async function startFakeServer(agents = [{ id: 'fleet:proof', friendly_name: 'proof', status: 'awake', machine_id: 'mini', env_name: 'testing', daemon_key: 'mini:testing' }]) {
  const metadataWrites = []
  const server = createHttpServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (req.url === '/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ agents }))
        return
      }
      if (req.url === '/api/set-metadata') {
        metadataWrites.push(JSON.parse(body || '{}'))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    metadataWrites,
    close: () => {
      server.closeAllConnections?.()
      return new Promise(resolveClose => server.close(resolveClose))
    },
  }
}

async function startFakeDaemon(socketPath, handler) {
  const requests = []
  const sockets = new Set()
  const server = createNetServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let raw = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => { raw += chunk })
    socket.on('end', async () => {
      try {
        const req = JSON.parse(raw)
        requests.push(req)
        const response = await handler(req, socket)
        socket.end(`${JSON.stringify(response)}\n`)
      } catch (err) {
        socket.end(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`)
      }
    })
  })
  await new Promise(resolveListen => server.listen(socketPath, resolveListen))
  return {
    requests,
    close: () => {
      for (const s of sockets) s.destroy()
      return new Promise(resolveClose => server.close(resolveClose))
    },
  }
}

function runCli(cliArgs, { home, config, serverUrl }) {
  return new Promise(resolveRun => {
    const cleanEnv = { ...process.env }
    for (const key of [
      'FLEET_ID', 'FLEET_LOCAL_ID', 'FLEET_MINT_ID', 'FLEET_NAME',
      'FLEET_HARNESS', 'FLEET_TMUX_SESSION', 'TMUX', 'TMUX_PANE',
      'TLDA_PERMISSION_GRANT', 'TLDA_PERMISSION_LEASE_FILE', 'TLDA_FENCED_SHELL',
      'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID',
    ]) delete cleanEnv[key]
    const child = spawn(process.execPath, [join(REPO, 'cli/tlda.mjs'), ...cliArgs], {
      cwd: REPO,
      env: {
        ...cleanEnv,
        HOME: home,
        TLDA_CONFIG_DIR: config,
        TLDA_SERVER: serverUrl,
        TLDA_ENV: 'testing',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('exit', status => resolveRun({ status, stdout, stderr }))
  })
}

function readLedgerGrant(config, id = 'fleet:proof') {
  const ledger = createPermissionLedger(join(config, 'fleet-daemon.db'))
  try {
    return ledger.get(id)?.permissionGrant || null
  } finally {
    ledger.close()
  }
}

test('tlda agent permissions hibernates and wakes immediately by default', async () => {
  const srv = await startFakeServer()
  const fx = makeFixture({ serverUrl: srv.url })
  const daemon = await startFakeDaemon(fx.socketPath, req => {
    assert.equal(req.op, 'restart')
    assert.equal(req.params.mint_id, 'mint-proof-1')
    assert.equal(req.params.agent_id, 'fleet:proof')
    assert.equal(req.params.tmux_session, 'fleet-proof-abc12345')
    assert.equal(req.params.permissionGrant, 'app-dev')
    assert.equal(req.params.wait_until_complete, true)
    const mintStore = new MintStore(join(fx.config, 'daemon-mints.sqlite'), { defaultEnvName: 'testing' })
    mintStore.updateProcessState('mint-proof-1', {
      tmux_session: 'fleet-proof-abc12345',
      permission_grant: 'app-dev',
      daemon_key: 'mini:testing',
    })
    mintStore.close()
    return {
      ok: true,
      result: {
        ok: true,
        killed: { ok: true },
        woke: { ok: true, resumed: true, permission_grant: 'app-dev' },
      },
    }
  })
  try {
    const out = await runCli(['agent', 'permissions', 'proof', 'app-dev'], {
      home: fx.home, config: fx.config, serverUrl: srv.url,
    })
    assert.equal(out.status, 0, out.stdout + out.stderr)
    assert.equal(daemon.requests.length, 1)
    assert.equal(readLedgerGrant(fx.config), 'app-dev')
    assert.equal(srv.metadataWrites.length, 1)
    assert.equal(srv.metadataWrites[0].permissionGrant, 'app-dev')
    assert.match(out.stdout, /hibernated and woken/)
    assert.doesNotMatch(out.stdout, /next launch|Wake locally with/)
  } finally {
    await daemon.close()
    await srv.close()
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('tlda agent permissions fails when daemon returns alreadyAlive without restarting', async () => {
  const srv = await startFakeServer()
  const fx = makeFixture({ serverUrl: srv.url })
  const daemon = await startFakeDaemon(fx.socketPath, () => ({
    ok: true,
    result: {
      ok: true,
      killed: { ok: true },
      woke: { ok: true, alreadyAlive: true },
    },
  }))
  try {
    const out = await runCli(['agent', 'permissions', 'proof', 'app-dev'], {
      home: fx.home, config: fx.config, serverUrl: srv.url,
    })
    assert.equal(out.status, 1)
    assert.match(out.stderr, /alreadyAlive|not restarted/)
    assert.doesNotMatch(out.stdout, /hibernated and woken/)
  } finally {
    await daemon.close()
    await srv.close()
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('tlda agent permissions fails when restarted runtime keeps the old permission grant', async () => {
  const srv = await startFakeServer()
  const fx = makeFixture({ serverUrl: srv.url })
  const daemon = await startFakeDaemon(fx.socketPath, () => ({
    ok: true,
    result: {
      ok: true,
      killed: { ok: true },
      woke: { ok: true, resumed: true, permission_grant: 'math' },
    },
  }))
  try {
    const out = await runCli(['agent', 'permissions', 'proof', 'app-dev'], {
      home: fx.home, config: fx.config, serverUrl: srv.url,
    })
    assert.equal(out.status, 1)
    assert.match(out.stderr, /restarted with "math", not "app-dev"/)
  } finally {
    await daemon.close()
    await srv.close()
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('tlda agent permissions refuses before mutating ledger when agent is on another machine', async () => {
  const srv = await startFakeServer([{
    id: 'fleet:proof', friendly_name: 'proof', status: 'awake', machine_id: 'air', env_name: 'testing', daemon_key: 'air:testing',
  }])
  const fx = makeFixture({ serverUrl: srv.url, withLocalMint: false })
  try {
    const out = await runCli(['agent', 'permissions', 'proof', 'app-dev'], {
      home: fx.home, config: fx.config, serverUrl: srv.url,
    })
    assert.equal(out.status, 1)
    assert.match(out.stderr, /no local mint.*air:testing/)
    assert.equal(readLedgerGrant(fx.config), 'math', 'must not mutate local ledger for remote agent')
    assert.equal(srv.metadataWrites.length, 0)
  } finally {
    await srv.close()
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('tlda agent permissions --on-wake and --ledger-only defer restart and update ledger only', async () => {
  for (const flag of ['--on-wake', '--ledger-only']) {
    const srv = await startFakeServer()
    const fx = makeFixture({ serverUrl: srv.url })
    const daemon = await startFakeDaemon(fx.socketPath, () => {
      throw new Error(`daemon should not be called with ${flag}`)
    })
    try {
      const out = await runCli(['agent', 'permissions', 'proof', 'app-dev', flag], {
        home: fx.home, config: fx.config, serverUrl: srv.url,
      })
      assert.equal(out.status, 0, out.stdout + out.stderr)
      assert.equal(daemon.requests.length, 0)
      assert.equal(readLedgerGrant(fx.config), 'app-dev')
      assert.match(out.stdout, /applies on its next wake/)
    } finally {
      await daemon.close()
      await srv.close()
      rmSync(fx.root, { recursive: true, force: true })
    }
  }
})

test('tlda agent permissions --dry-run does not mutate ledger or call daemon', async () => {
  const srv = await startFakeServer()
  const fx = makeFixture({ serverUrl: srv.url })
  try {
    const out = await runCli(['agent', 'permissions', 'proof', 'app-dev', '--dry-run'], {
      home: fx.home, config: fx.config, serverUrl: srv.url,
    })
    assert.equal(out.status, 0, out.stdout + out.stderr)
    assert.match(out.stdout, /hibernate and wake the agent now/)
    assert.equal(readLedgerGrant(fx.config), 'math')
    assert.equal(srv.metadataWrites.length, 0)
  } finally {
    await srv.close()
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('tlda agent wake --permissions fails if daemon reports alreadyAlive', async () => {
  const srv = await startFakeServer()
  const fx = makeFixture({ serverUrl: srv.url, initialGrant: 'app-dev' })
  const daemon = await startFakeDaemon(fx.socketPath, () => ({
    ok: true,
    result: { ok: true, alreadyAlive: true, agent_id: 'fleet:proof', tmux_session: 'fleet-proof-abc12345' },
  }))
  try {
    const out = await runCli(['agent', 'wake', 'proof', '--permissions', 'app-dev'], {
      home: fx.home, config: fx.config, serverUrl: srv.url,
    })
    assert.equal(out.status, 1)
    assert.match(out.stderr, /still running under its old process.*tlda agent permissions/)
    assert.doesNotMatch(out.stdout, /Woke /)
  } finally {
    await daemon.close()
    await srv.close()
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('assertWakePermissionChangeAllowed refuses live runtime unless takeover_existing', async () => {
  const facts = { mintId: 'm1', fleetId: 'fleet:proof', friendlyName: 'proof' }
  await assert.rejects(
    assertWakePermissionChangeAllowed({ facts, wakeParams: { permissionGrant: 'app-dev' }, processAlive: async () => true }),
    err => err.permanent === true && /still alive.*tlda agent permissions proof app-dev/.test(err.message),
  )
  await assert.rejects(
    assertWakePermissionChangeAllowed({ facts, wakeParams: { permission_grant: 'app-dev' }, processAlive: async () => true }),
    err => err.permanent === true && /still alive/.test(err.message),
  )
  await assertWakePermissionChangeAllowed({ facts, wakeParams: { permissionGrant: 'app-dev' }, processAlive: async () => false })
  await assertWakePermissionChangeAllowed({ facts, wakeParams: { permissionGrant: 'app-dev', takeover_existing: true }, processAlive: async () => true })
  await assertWakePermissionChangeAllowed({ facts, wakeParams: {}, processAlive: async () => true })
})

test('createRestart forwards tmux_session hint to killSession', async () => {
  let killArgs = null
  const restart = createRestart({
    store: { resolve: () => ({ mintId: 'm1', fleetId: 'fleet:proof', friendlyName: 'proof', processState: {} }) },
    killSession: async args => { killArgs = args; return { ok: true } },
    listSessions: async () => ({ sessions: [] }),
    wakeMint: async () => ({ ok: true, resumed: true }),
  })
  const res = await restart({ mint_id: 'm1', agent_id: 'fleet:proof', tmux_session: 'fleet-proof-abc12345', permissionGrant: 'app-dev' })
  assert.equal(res.ok, true)
  assert.equal(killArgs.tmux_session, 'fleet-proof-abc12345')
})
