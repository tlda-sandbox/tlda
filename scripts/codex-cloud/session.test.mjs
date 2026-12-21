import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fingerprint, installed, prepare, sessionEnv, start, startArgs } from './session.mjs'
import { install } from './install.mjs'
import { runtimeFingerprint, runtimePrefix, runtimeReady, readRuntime, runtimeNpmCli, ensureRuntime } from './runtime.mjs'

const GiB = 1024 ** 3

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-session-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'patches'))
  for (const f of ['package.json', 'package-lock.json']) writeFileSync(join(root, f), '{}')
  mkdirSync(join(root, 'scripts/codex-cloud'), { recursive: true })
  writeFileSync(join(root, 'scripts/codex-cloud/runtime.lock.json'), '{"node":{"version":"24.19.0"}}')
  writeFileSync(join(root, 'scripts/codex-cloud/runtime.py'), '# fixture, never executed\n')
  writeFileSync(join(root, 'scripts/cloud-lean-toolchain.sh'), '# fixture, never executed\n')
  return root
}
function runtime(root) {
  const prefix = runtimePrefix(root)
  const elanHome = join(prefix, 'elan')
  const leanBin = join(elanHome, 'bin')
  const cacheBin = join(elanHome, 'tlda/bin')
  const paths = [join(prefix, 'node/bin'), join(prefix, 'bin'), cacheBin, leanBin]
  const node = join(paths[0], 'node')
  for (const file of [node, ...['R', 'Rscript', 'quarto', 'chromium'].map(bin => join(paths[1], bin)),
    ...['elan', 'lean', 'lake'].map(bin => join(leanBin, bin)), runtimeNpmCli(root),
    join(cacheBin, 'lake'), join(elanHome, 'tlda/venv/bin/python3')]) {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, '# fixture')
    chmodSync(file, 0o755)
  }
  const env = { R_HOME: join(prefix, 'r'), RHOME: join(prefix, 'r'), R_LIBS_USER: join(prefix, 'r-library'), R_LIBS_SITE: join(prefix, 'r-library'), CHROMIUM_PATH: join(paths[1], 'chromium'), XDG_CACHE_HOME: join(prefix, 'cache'), ELAN_HOME: elanHome }
  const receipt = { fingerprint: runtimeFingerprint(root), node, paths, env }
  writeFileSync(join(prefix, 'receipt.json'), JSON.stringify(receipt))
  return receipt
}
function dependencies(root) {
  mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
  for (const bin of ['vite', 'tsc']) writeFileSync(join(root, 'node_modules/.bin', bin), '')
}
test('frozen install receipt skips only unchanged inputs; failed install leaves no receipt', async t => {
  const root = fixture(t)
  let calls = 0
  const launch = (cmd, args, options) => {
    calls++
    assert.equal(cmd, join(runtimePrefix(root), 'node/bin/node'))
    assert.deepEqual(args, [runtimeNpmCli(root), 'ci', '--foreground-scripts', '--no-audit', '--no-fund'])
    assert.equal(options.env.TLDA_ENV, 'codex-build')
    dependencies(root)
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('exit', calls === 1 ? 9 : 0))
    return child
  }
  assert.equal(await install(root, { launch, ensureRuntime: async () => runtime(root), measure: () => 100 }), 9)
  assert.equal(installed(root), false)
  assert.equal(await install(root, { launch, ensureRuntime: async () => runtime(root), measure: () => 100 }), 0)
  assert.equal(installed(root), true)
  assert.equal(await install(root, { launch, measure: () => 100 }), 0)
  assert.equal(calls, 2)
  writeFileSync(join(root, 'package-lock.json'), '{"changed":true}')
  assert.equal(installed(root), false)
  assert.throws(() => start(root), /Dependencies absent or changed/)
})
test('setup isolates endpoints, refuses changed config and bounds disk before npm', async t => {
  const root = fixture(t)
  const env = sessionEnv(root, { PATH: '/bin', TLDA_SERVER: 'https://production.invalid', FLEET_ID: 'parent', CLAUDE_SESSION_ID: 'parent' })
  assert.equal(env.TLDA_SERVER, undefined)
  assert.equal(env.FLEET_ID, undefined)
  assert.equal(env.CLAUDE_SESSION_ID, undefined)
  const config = JSON.parse(readFileSync(join(prepare(root), 'daemon.yaml')))
  assert.equal(config.environments.values['codex-build'].database, 'http://127.0.0.1:5190')
  await assert.rejects(install(root, {
    measure: () => 10 * GiB, launch: () => assert.fail('must not spawn'),
  }), /budget exceeded before installation\. Observed 10737418240 bytes against the 10 GiB limit/)
  writeFileSync(join(prepare(root), 'server.yaml'), 'changed')
  assert.throws(() => prepare(root), /Refusing to overwrite/)
})
test('checkout dotenv cannot reintroduce production configuration', t => {
  const root = fixture(t)
  for (const file of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    writeFileSync(join(root, file), 'TEST_ONLY=1')
    assert.throws(() => prepare(root), /refuses checkout .env/)
    rmSync(join(root, file))
  }
})
test('start uses only existing loopback launcher; status and stop do not require a fresh receipt', t => {
  const root = fixture(t)
  const prepared = runtime(root)
  dependencies(root)
  writeFileSync(join(root, 'node_modules/.codex-install-receipt'), fingerprint(root))
  for (const verb of ['start', 'status', 'stop', 'url']) {
    assert.equal(start(root, verb, (cmd, args, options) => {
      assert.equal(cmd, prepared.node)
      assert.deepEqual(args, startArgs(root, verb))
      assert.deepEqual(args.slice(1), ['serve', verb, '--loopback', '--state-dir', join(root, '.tlda-codex/previews'), ...(verb === 'start' ? ['--foreground'] : [])])
      assert.equal(options.cwd, root)
      return { status: 7 }
    }), 7)
  }
  assert.throws(() => startArgs(root, '--sandbox'), /Expected/)
  writeFileSync(join(root, 'patches/change.patch'), 'patch')
  assert.equal(installed(root), false)
  assert.equal(start(root, 'stop', () => ({ status: 0 })), 0)
  assert.equal(existsSync(join(root, '.tlda-codex/previews')), false)
})

test('runtime preparation precedes npm, pins its node, and keeps registry settings while overriding runtime paths', async t => {
  const root = fixture(t)
  const commands = []
  const log = t.mock.method(console, 'log', () => {})
  const samples = [5, 5, 9, 9, 8].map(size => size * GiB)
  const status = await install(root, { measure: () => samples.shift(), launch: (cmd, args, options) => {
    commands.push(cmd)
    assert.equal(options.detached, true)
    if (cmd === 'python3') {
      assert.deepEqual(args, [join(root, 'scripts/codex-cloud/runtime.py'), '--prefix', runtimePrefix(root), '--manifest', join(root, 'scripts/codex-cloud/runtime.lock.json')])
      runtime(root)
    } else {
      assert.equal(cmd, readRuntime(root).node)
      assert.ok(options.env.PATH.startsWith(readRuntime(root).paths.join(':')))
      dependencies(root)
    }
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('exit', 0))
    return child
  } })
  assert.equal(status, 0)
  assert.equal(installed(root), true)
  assert.deepEqual(samples, [])
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['Checkout disk usage was 9663676416 bytes at the sampled peak and 8589934592 bytes after npm ci.'],
  ])
  assert.deepEqual(commands, ['python3', readRuntime(root).node])
  const env = sessionEnv(root, { PATH: '/bin', HTTPS_PROXY: 'http://proxy.invalid', npm_config_registry: 'https://registry.invalid', R_HOME: '/wrong', TLDA_FLEET_DB: '/shared' })
  assert.equal(env.R_HOME, readRuntime(root).env.R_HOME)
  assert.equal(env.ELAN_HOME, join(runtimePrefix(root), 'elan'))
  const paths = env.PATH.split(':')
  assert.ok(paths.includes(join(env.ELAN_HOME, 'tlda/bin')))
  assert.ok(paths.indexOf(join(env.ELAN_HOME, 'bin')) > paths.indexOf(join(env.ELAN_HOME, 'tlda/bin')))
  assert.equal(env.HTTPS_PROXY, 'http://proxy.invalid')
  assert.equal(env.npm_config_registry, 'https://registry.invalid')
  assert.equal(env.TLDA_FLEET_DB, undefined)
})

test('runtime receipt needs current inputs and executables; dependency fingerprint is bootstrap-Node independent', t => {
  const root = fixture(t)
  const prepared = runtime(root)
  dependencies(root)
  const before = fingerprint(root)
  const descriptor = Object.getOwnPropertyDescriptor(process, 'version')
  try {
    Object.defineProperty(process, 'version', { ...descriptor, value: 'v18.0.0' })
    assert.equal(fingerprint(root), before)
  } finally { Object.defineProperty(process, 'version', descriptor) }
  writeFileSync(join(root, 'node_modules/.codex-install-receipt'), before)
  assert.equal(installed(root), true)
  for (const executable of [prepared.env.CHROMIUM_PATH, join(prepared.env.ELAN_HOME, 'bin/lake'),
    join(prepared.env.ELAN_HOME, 'tlda/bin/lake')]) {
    chmodSync(executable, 0o644)
    assert.equal(runtimeReady(root), false)
    assert.equal(start(root, 'status', cmd => { assert.equal(cmd, prepared.node); return { status: 0 } }), 0)
    chmodSync(executable, 0o755)
    assert.equal(runtimeReady(root), true)
  }
  delete prepared.env.ELAN_HOME
  writeFileSync(join(runtimePrefix(root), 'receipt.json'), JSON.stringify(prepared))
  assert.equal(runtimeReady(root), false)
  assert.equal(start(root, 'stop', cmd => { assert.equal(cmd, prepared.node); return { status: 0 } }), 0)
  for (const helper of ['scripts/codex-cloud/runtime.py', 'scripts/cloud-lean-toolchain.sh']) {
    runtime(root)
    assert.equal(runtimeReady(root), true)
    writeFileSync(join(root, helper), '# changed')
    assert.equal(runtimeReady(root), false)
  }
  assert.notEqual(fingerprint(root), before)
  assert.equal(start(root, 'stop', cmd => { assert.equal(cmd, prepared.node); return { status: 0 } }), 0)
  rmSync(runtimePrefix(root), { recursive: true, force: true })
  assert.equal(start(root, 'status', cmd => { assert.equal(cmd, process.execPath); return { status: 0 } }), 0)
})

test('runtime failure never proceeds to npm or writes a successful dependency receipt', async t => {
  const root = fixture(t)
  let calls = 0
  await assert.rejects(install(root, { measure: () => 100, launch: cmd => {
    calls++
    assert.equal(cmd, 'python3')
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('exit', 23))
    return child
  } }), /Runtime preparation failed|runtime preparation failed/)
  assert.equal(calls, 1)
  assert.equal(existsSync(join(root, 'node_modules/.codex-install-receipt')), false)
  await assert.rejects(ensureRuntime(root, { runBounded: async () => 0 }), /did not produce/)
})

test('runtime process shares the install timeout/disk budget and only its process group is terminated', async t => {
  for (const kind of ['timeout', 'disk']) {
    const root = fixture(t)
    let measured = 0, spawned = 0
    let child
    await assert.rejects(install(root, {
      timeoutMs: kind === 'timeout' ? 15 : 1000, pollMs: 1,
      measure: () => ++measured > 2 && kind === 'disk' ? 10 * GiB : 100,
      launch: cmd => { assert.equal(cmd, 'python3'); spawned++; child = new EventEmitter(); child.pid = 123456; return child },
      terminate: actual => { assert.equal(actual, child); queueMicrotask(() => child.emit('exit', null)) },
    }), kind === 'timeout' ? /600 second installation budget exceeded/
      : /budget exceeded during runtime preparation\. Observed 10737418240 bytes against the 10 GiB limit/)
    assert.equal(spawned, 1)
    assert.equal(installed(root), false)
  }
})

test('reaching 10 GiB at the final npm sample prevents a successful dependency receipt', async t => {
  const root = fixture(t)
  let bytes = 9 * GiB
  await assert.rejects(install(root, {
    ensureRuntime: async () => runtime(root),
    measure: () => bytes,
    launch: () => {
      dependencies(root)
      const child = new EventEmitter()
      queueMicrotask(() => {
        bytes = 10 * GiB
        child.emit('exit', 0)
      })
      return child
    },
  }), /budget exceeded after npm ci\. Observed 10737418240 bytes against the 10 GiB limit/)
  assert.equal(existsSync(join(root, 'node_modules/.codex-install-receipt')), false)
})
