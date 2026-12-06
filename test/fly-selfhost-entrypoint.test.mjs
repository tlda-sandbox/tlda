import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { configureSelfhostDaemonYaml } from '../scripts/configure-selfhost-fly.mjs'
import { findFreePort } from '../cli/lib/dev-vite.mjs'
import { natsServerBinary } from '../cli/lib/preview-broker.mjs'

const ROOT = resolve(import.meta.dirname, '..')

test('fly-selfhost.toml template exposes no public Fly HTTP/TCP service', () => {
  const toml = readFileSync(join(ROOT, 'config/examples/fly-selfhost.toml'), 'utf8')
  assert.doesNotMatch(toml, /^\[http_service\]/m, 'must not expose a public [http_service]')
  assert.doesNotMatch(toml, /^\[\[services\]\]/m, 'must not expose public [[services]]')
  assert.match(toml, /dockerfile\s*=\s*"Dockerfile\.selfhost"/)
  assert.match(toml, /destination\s*=\s*"\/data"/)
})

test('Dockerfile.selfhost builds cleanly from public repo with no private paths', () => {
  const df = readFileSync(join(ROOT, 'Dockerfile.selfhost'), 'utf8')
  assert.doesNotMatch(df, /deploy-teaching-authority|cormorant-matrix|\/Users\/skip/)
  assert.match(df, /nats-server/)
  assert.match(df, /tailscale/)
  assert.match(df, /fly-entrypoint-selfhost\.sh/)
  assert.match(df, /\/usr\/local\/bin\/tlda/)
  assert.match(df, /@anthropic-ai\/claude-code/)
})

test('docker-compose.yml provides a zero-account loopback local evaluation harness on Dockerfile.selfhost', () => {
  const raw = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8')
  assert.doesNotMatch(raw, /deploy-teaching-authority|cormorant-matrix|\/Users\/skip/)
  const compose = parseYaml(raw)
  const svc = compose?.services?.tlda
  assert.ok(svc, 'docker-compose.yml must define services.tlda')
  assert.equal(svc.build?.dockerfile, 'Dockerfile.selfhost')
  assert.equal(String(svc.environment?.TLDA_SELFHOST_SKIP_TAILSCALE), '1')
  assert.ok(Array.isArray(svc.ports) && svc.ports.length > 0)
  for (const portSpec of svc.ports) {
    assert.match(String(portSpec), /^127\.0\.0\.1:/, 'local evaluation port must bind to host loopback only')
  }
  assert.ok(Array.isArray(svc.volumes) && svc.volumes.some(v => String(v).endsWith(':/data')))
  assert.ok(svc.healthcheck?.test, 'docker-compose.yml must include a healthcheck')
})

test('configureSelfhostDaemonYaml sets tailnet public origin on local and loopback for in-container daemon', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-selfhost-cfg-'))
  try {
    const starter = `machineId: old\nenvironments:\n  default: local\n  values:\n    local:\n      database: http://localhost:5176\n      store: http://localhost:5176\n      licenseKey: ""\n`
    const daemonPath = join(dir, 'daemon.yaml')
    writeFileSync(daemonPath, starter, 'utf8')

    configureSelfhostDaemonYaml({
      configDir: dir,
      publicOrigin: 'https://tlda.example.com/',
      port: 5176,
      machineId: 'my-tlda',
      licenseKey: 'tldraw-test-key',
    })
    const parsed = parseYaml(readFileSync(daemonPath, 'utf8'))
    assert.equal(parsed.machineId, 'my-tlda')
    assert.equal(parsed.environments.default, 'local')
    assert.equal(parsed.environments.values.local.database, 'https://tlda.example.com')
    assert.equal(parsed.environments.values.local.store, 'https://tlda.example.com')
    assert.equal(parsed.environments.values.local.licenseKey, 'tldraw-test-key')
    assert.equal(parsed.environments.values.loopback.database, 'http://127.0.0.1:5176')
    assert.equal(parsed.environments.values.loopback.store, 'http://127.0.0.1:5176')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fly-entrypoint-selfhost.sh boots config, NATS broker, unified-server, and fleet-daemon on a fresh volume and preserves state on restart', async t => {
  const nats = natsServerBinary()
  if (!nats.path) {
    t.skip(`nats-server not on PATH (${nats.error})`)
    return
  }
  const persistDir = mkdtempSync(join(tmpdir(), 'tlda-selfhost-vol-'))
  const port = await findFreePort(18500, ['127.0.0.1'])
  const brokerPort = await findFreePort(19422, ['127.0.0.1'])
  const brokerWsPort = await findFreePort(brokerPort + 1, ['127.0.0.1'])
  let child = null
  const logs = []
  const stopChild = async () => {
    if (!child || child.exitCode != null) return
    child.kill('SIGTERM')
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* already exited */ }
        resolve()
      }, 5000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
    child = null
  }

  try {
    const env = {
      ...process.env,
      HOME: persistDir,
      TLDA_APP_DIR: ROOT,
      TLDA_PERSIST_DIR: persistDir,
      TLDA_SELFHOST_SKIP_TAILSCALE: '1',
      TS_HOSTNAME: 'selfhost-test',
      PORT: String(port),
      TLDA_BROKER_PORT: String(brokerPort),
      TLDA_BROKER_WS_PORT: String(brokerWsPort),
    }
    delete env.TLDA_BROKER_PASSWORD
    delete env.DEEPGRAM_API_KEY
    delete env.TLDA_CONFIG_DIR
    delete env.TLDA_ENV
    delete env.TLDA_MACHINE_ID
    delete env.FLEET_DAEMON_KEY

    child = spawn('/bin/sh', [join(ROOT, 'scripts/fly-entrypoint-selfhost.sh')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', d => logs.push(String(d)))
    child.stderr.on('data', d => logs.push(String(d)))

    const healthUrl = `http://127.0.0.1:${port}/api/health`
    const deadline = Date.now() + 60_000
    let health = null
    let lastBody = null
    while (Date.now() < deadline) {
      if (child.exitCode != null) {
        assert.fail(`entrypoint exited early (${child.exitCode}):\n${logs.join('')}`)
      }
      try {
        const res = await fetch(healthUrl)
        if (res.ok) {
          const body = await res.json()
          lastBody = body
          const machines = body.machines || body.daemons || []
          if (body.ok && body.broker === 'up' && Array.isArray(machines) && machines.length > 0) {
            health = body
            break
          }
        }
      } catch { /* wait for boot */ }
      await new Promise(r => setTimeout(r, 250))
    }
    assert.ok(health, `entrypoint did not reach healthy server+broker+daemon (lastBody=${JSON.stringify(lastBody)}):\n${logs.join('')}`)
    assert.equal(health.broker, 'up')
    const machines = health.machines || health.daemons || []
    assert.ok(machines.some(m => String(m).includes('selfhost-test')), `expected machine selfhost-test in ${JSON.stringify(machines)}`)

    // Verify persisted config + broker password created cleanly on volume.
    const passFile = join(persistDir, 'config/broker/password')
    assert.ok(existsSync(passFile))
    const pass1 = readFileSync(passFile, 'utf8')
    assert.equal(statSync(passFile).mode & 0o077, 0, 'broker password must be owner-only (0600)')
    // No DEEPGRAM_API_KEY: no bridge, and server.yaml names none.
    assert.doesNotMatch(logs.join(''), /deepgram bridge/)
    assert.equal(parseYaml(readFileSync(join(persistDir, 'config/server.yaml'), 'utf8')).deepgramBridgeUrl, undefined)

    await stopChild()

    // Verify second boot preserves persisted broker password without overwriting it.
    const secondBoot = spawn('/bin/sh', [join(ROOT, 'scripts/fly-entrypoint-selfhost.sh')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    child = secondBoot
    const logs2 = []
    secondBoot.stdout.on('data', d => logs2.push(String(d)))
    secondBoot.stderr.on('data', d => logs2.push(String(d)))
    const deadline2 = Date.now() + 60_000
    let health2 = null
    while (Date.now() < deadline2) {
      if (secondBoot.exitCode != null) {
        assert.fail(`second boot exited early (${secondBoot.exitCode}):\n${logs2.join('')}`)
      }
      try {
        const res = await fetch(healthUrl)
        if (res.ok) {
          const body = await res.json()
          if (body.ok && body.broker === 'up') {
            health2 = body
            break
          }
        }
      } catch { /* wait for reboot */ }
      await new Promise(r => setTimeout(r, 250))
    }
    assert.ok(health2, `second boot did not become healthy:\n${logs2.join('')}`)
    assert.equal(readFileSync(passFile, 'utf8'), pass1, 'second boot must preserve existing broker password')
  } finally {
    await stopChild()
    rmSync(persistDir, { recursive: true, force: true })
  }
})

test('configureSelfhostDaemonYaml points server.yaml at the Deepgram bridge only when it is given one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-selfhost-dg-'))
  try {
    writeFileSync(join(dir, 'daemon.yaml'), 'environments:\n  default: local\n  values: {}\n', 'utf8')
    writeFileSync(join(dir, 'server.yaml'), 'tokenGating: false\n', 'utf8')
    configureSelfhostDaemonYaml({ configDir: dir, publicOrigin: 'https://tlda.example.com' })
    assert.equal(readFileSync(join(dir, 'server.yaml'), 'utf8'), 'tokenGating: false\n', 'no bridge: server.yaml unchanged')
    const result = configureSelfhostDaemonYaml({ configDir: dir, publicOrigin: 'https://tlda.example.com', deepgramBridgeUrl: 'ws://127.0.0.1:8180', deepgramDirectUrl: 'wss://tlda.example.com/voice/deepgram-sdk' })
    assert.equal(result.deepgramBridgeUrl, 'ws://127.0.0.1:8180')
    const server = parseYaml(readFileSync(join(dir, 'server.yaml'), 'utf8'))
    assert.equal(server.deepgramBridgeUrl, 'ws://127.0.0.1:8180')
    assert.equal(server.deepgramDirectUrl, 'wss://tlda.example.com/voice/deepgram-sdk')
    assert.equal(server.tokenGating, false, 'the rest of server.yaml is kept')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('with DEEPGRAM_API_KEY the entrypoint starts the bridge, the server offers Deepgram, and a page on a separate frontend reaches it', async t => {
  const nats = natsServerBinary()
  if (!nats.path) {
    t.skip(`nats-server not on PATH (${nats.error})`)
    return
  }
  const persistDir = mkdtempSync(join(tmpdir(), 'tlda-selfhost-dg-vol-'))
  const port = await findFreePort(18600, ['127.0.0.1'])
  const brokerPort = await findFreePort(19522, ['127.0.0.1'])
  const brokerWsPort = await findFreePort(brokerPort + 1, ['127.0.0.1'])
  const bridgePort = await findFreePort(18680, ['127.0.0.1'])
  const env = {
    ...process.env, HOME: persistDir, TLDA_APP_DIR: ROOT, TLDA_PERSIST_DIR: persistDir,
    TLDA_SELFHOST_SKIP_TAILSCALE: '1', TS_HOSTNAME: 'selfhost-dg-test', PORT: String(port),
    TLDA_BROKER_PORT: String(brokerPort), TLDA_BROKER_WS_PORT: String(brokerWsPort),
    // A placeholder: the bridge needs a key to start, and nothing here calls Deepgram.
    DEEPGRAM_API_KEY: 'placeholder-not-a-key', TLDA_DEEPGRAM_BRIDGE_PORT: String(bridgePort),
    // Read through a separate frontend, as a relay page does.
    TLDA_FRONTEND_URL: 'https://frontend.example/',
  }
  for (const key of ['TLDA_BROKER_PASSWORD', 'TLDA_CONFIG_DIR', 'TLDA_ENV', 'TLDA_MACHINE_ID', 'FLEET_DAEMON_KEY']) delete env[key]
  const logs = []
  const child = spawn('/bin/sh', [join(ROOT, 'scripts/fly-entrypoint-selfhost.sh')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', d => logs.push(String(d)))
  child.stderr.on('data', d => logs.push(String(d)))
  try {
    const deadline = Date.now() + 60_000
    let backends = null
    while (Date.now() < deadline && !backends) {
      if (child.exitCode != null) assert.fail(`entrypoint exited early (${child.exitCode}):\n${logs.join('')}`)
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/voice/backends`)
        if (res.ok) backends = (await res.json()).backends
      } catch { /* wait for boot */ }
      if (!backends) await new Promise(r => setTimeout(r, 250))
    }
    assert.ok(backends, `server never answered /api/voice/backends:\n${logs.join('')}`)
    assert.ok(backends.some(b => b.value === 'deepgram-sdk'), `Deepgram not offered: ${JSON.stringify(backends)}`)
    const url = `ws://127.0.0.1:${bridgePort}`
    assert.match(logs.join(''), new RegExp(`\\[selfhost\\] deepgram bridge started at ${url.replace(/[.]/g, '\\.')} \\(DEEPGRAM_API_KEY is set\\)`))
    assert.equal(parseYaml(readFileSync(join(persistDir, 'config/server.yaml'), 'utf8')).deepgramBridgeUrl, url)
    // The browser's address: the server's own voice relay at its public
    // origin, as the start reply hands it to the page.
    const directUrl = `ws://127.0.0.1:${port}/voice/deepgram-sdk`
    assert.equal(parseYaml(readFileSync(join(persistDir, 'config/server.yaml'), 'utf8')).deepgramDirectUrl, directUrl)
    const start = await (await fetch(`http://127.0.0.1:${port}/api/voice/deepgram-sdk/start`, { method: 'POST' })).json()
    assert.equal(start.ok, true, JSON.stringify(start))
    assert.equal(start.directUrl, directUrl)
    // A page served from the frontend opens that address: the server relays it
    // to the bridge, whose hello comes back through the relay.
    const { WebSocket } = await import('ws')
    const seen = []
    const hello = await new Promise((resolve, reject) => {
      const ws = new WebSocket(start.directUrl, { headers: { Origin: 'https://frontend.example' } })
      const timer = setTimeout(() => { ws.terminate(); reject(new Error(`no bridge hello through the voice relay within 10s; saw ${JSON.stringify(seen)}`)) }, 10_000)
      ws.on('message', data => {
        const message = JSON.parse(String(data))
        seen.push(message)
        if (message.type === 'hello') { clearTimeout(timer); ws.close(); resolve(message) }
      })
      ws.once('error', error => { clearTimeout(timer); reject(error) })
    })
    assert.equal(hello.type, 'hello')
    assert.equal(hello.implementation, 'sdk')
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => { const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* the child already exited */ } resolve() }, 5000); child.once('exit', () => { clearTimeout(timer); resolve() }) })
    rmSync(persistDir, { recursive: true, force: true })
  }
})
