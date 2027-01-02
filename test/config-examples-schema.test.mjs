// Every shipped example under config/examples/ must parse cleanly, pass the
// live schema validators the server and daemon enforce at startup, and stay
// free of personal identities or private hosts.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { parse as parseYaml } from 'yaml'
import { readDaemonConfig, readDaemonConfigLeniently } from '../agent-launch/permission-ledger.mjs'

import {
  resolveStrictEnvironmentAuthority,
  validateDaemonConfigTopLevel,
  validateServerConfigTopLevel,
} from '../shared/daemon-config-schema.mjs'

const ROOT = join(import.meta.dirname, '..')
const EXAMPLES_DIR = join(ROOT, 'config', 'examples')

function runNode(args, env) {
  const clean = { ...process.env, ...env }
  for (const key of ['TLDA_ENV', 'TLDA_BROKER_PASSWORD', 'TMUX', 'TMUX_PANE']) delete clean[key]
  return new Promise(resolve => execFile(process.execPath, args, { env: clean, timeout: 60_000 }, (error, stdout, stderr) =>
    resolve({ code: error ? (error.code ?? 1) : 0, out: `${stdout}${stderr}` })))
}

test('every config/examples/daemon-*.yaml passes live daemon schema, environment authority, and statusScanSeconds', () => {
  const files = readdirSync(EXAMPLES_DIR).filter(name => /^daemon-.*\.yaml$/.test(name)).sort()
  assert.ok(files.length >= 3, `expected at least 3 daemon example configs, found ${files.join(', ')}`)

  const savedEnv = process.env.TLDA_ENV
  delete process.env.TLDA_ENV
  try {
    for (const file of files) {
      const fullPath = join(EXAMPLES_DIR, file)
      const rawText = readFileSync(fullPath, 'utf8')
      const parsed = parseYaml(rawText)
      assert.doesNotThrow(
        () => validateDaemonConfigTopLevel(parsed, fullPath),
        `${file} failed validateDaemonConfigTopLevel`,
      )
      assert.doesNotThrow(
        () => resolveStrictEnvironmentAuthority(parsed),
        `${file} failed resolveStrictEnvironmentAuthority`,
      )
      assert.equal(
        typeof parsed.statusScanSeconds,
        'number',
        `${file}: statusScanSeconds must be set (daemon refuses to start without a positive number)`,
      )
      assert.ok(parsed.statusScanSeconds > 0, `${file}: statusScanSeconds must be > 0`)
      assert.doesNotMatch(rawText, /fleet:skip\b/i, `${file}: example config must not contain personal identities`)
    }
  } finally {
    if (savedEnv !== undefined) process.env.TLDA_ENV = savedEnv
  }
})

test('every config/examples/server-*.yaml passes live server schema validation', () => {
  const files = readdirSync(EXAMPLES_DIR).filter(name => /^server-.*\.yaml$/.test(name)).sort()
  assert.ok(files.length >= 1, 'expected at least config/examples/server-starter.yaml')

  for (const file of files) {
    const fullPath = join(EXAMPLES_DIR, file)
    const rawText = readFileSync(fullPath, 'utf8')
    const parsed = parseYaml(rawText)
    assert.doesNotThrow(
      () => validateServerConfigTopLevel(parsed, fullPath),
      `${file} failed validateServerConfigTopLevel`,
    )
    assert.ok(parsed.buildMaxConcurrency >= 2, `${file}: buildMaxConcurrency should be >= 2`)
    assert.ok(parsed.broker?.url?.startsWith('nats://127.0.0.1:'), `${file}: localhost starter broker should bind loopback`)
  }
})

test('tlda config init output passes daemon + server schema and getStatusScanMs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-init-schema-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const probe = `
    const cfg = await import(${JSON.stringify(join(ROOT, 'shared', 'config.mjs'))})
    const schema = await import(${JSON.stringify(join(ROOT, 'shared', 'daemon-config-schema.mjs'))})
    const { parse } = await import('yaml')
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    cfg.initConfig()
    const daemonRaw = parse(readFileSync(join(cfg.CONFIG_DIR, 'daemon.yaml'), 'utf8'))
    const serverRaw = parse(readFileSync(join(cfg.CONFIG_DIR, 'server.yaml'), 'utf8'))
    schema.validateDaemonConfigTopLevel(daemonRaw, 'daemon.yaml')
    schema.validateServerConfigTopLevel(serverRaw, 'server.yaml')
    const resolved = cfg.resolveConfig()
    const scanMs = cfg.getStatusScanMs()
    const server = cfg.loadServerConfig()
    console.log(JSON.stringify({ env: resolved.name, store: resolved.store.http, scanMs, buildMaxConcurrency: server.buildMaxConcurrency, brokerUrl: server.broker?.url }))
  `
  const result = await runNode(['--input-type=module', '-e', probe], { TLDA_CONFIG_DIR: dir })
  assert.equal(result.code, 0, result.out)
  const summary = JSON.parse(result.out.trim().split('\n').pop())
  assert.equal(summary.env, 'local')
  assert.equal(summary.store, 'http://localhost:5176')
  assert.equal(summary.scanMs, 3000)
  assert.equal(summary.buildMaxConcurrency, 2)
  assert.equal(summary.brokerUrl, 'nats://127.0.0.1:14322')
})

test('a setting this release does not know stops the daemon, but not the programs that only look up their server', () => {
  const environments = { default: 'local', values: { local: { database: 'http://127.0.0.1:1', store: 'http://127.0.0.1:1', licenseKey: '' } } }
  const root = { environments, addedByALaterRelease: true }
  assert.throws(() => validateDaemonConfigTopLevel(root), /unknown key\(s\): addedByALaterRelease/)
  assert.equal(resolveStrictEnvironmentAuthority(root, 'local').name, 'local')
  const file = join(mkdtempSync(join(tmpdir(), 'later-setting-')), 'daemon.yaml')
  writeFileSync(file, JSON.stringify(root))
  assert.throws(() => readDaemonConfig(file), /addedByALaterRelease/)
  assert.deepEqual(readDaemonConfigLeniently(file), { environments })
  rmSync(dirname(file), { recursive: true })
  assert.throws(() => resolveStrictEnvironmentAuthority({ ...root, terminalInputAllowed: 'yes' }, 'local'), /terminalInputAllowed/)
})
