import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MintStore } from '../daemon/mint-store.mjs'
import { attachToAgent } from './tlda.mjs'

const empty = { mintId: 'mint-pending', friendlyName: 'reader', envName: 'testing', processState: null }
const bound = {
  mintId: 'mint-bound', fleetId: 'fleet:bound', friendlyName: 'reader', envName: 'testing',
  processState: { tmux_session: 'fleet-reader' },
}

function attachCli(t) {
  const directory = mkdtempSync(join(tmpdir(), 'tlda-agent-attach-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const environment = { database: 'http://127.0.0.1:1', store: 'http://127.0.0.1:1', licenseKey: '' }
  writeFileSync(join(directory, 'daemon.yaml'), JSON.stringify({
    environments: { default: 'preview', values: { testing: environment, preview: environment } },
  }))
  writeFileSync(join(directory, 'tmux'), `#!/bin/sh
[ "$2" = -t ] || exit 91
case "$1:$3" in
  has-session:=fleet-reader|has-session:=fleet-preview) exit 0 ;;
  attach-session:=fleet-reader|attach-session:=fleet-preview) printf '%s\\n' "$3" ;;
  *) exit 92 ;;
esac
`, { mode: 0o700 })
  const cli = fileURLToPath(new URL('./tlda.mjs', import.meta.url))
  return {
    directory,
    ledgerFile: join(directory, 'daemon-mints.sqlite'),
    run: (name, envName = 'testing') => spawnSync(process.execPath, [cli, '--env', envName, 'agent', 'attach', name], {
      env: { PATH: directory, TLDA_CONFIG_DIR: directory }, encoding: 'utf8', timeout: 15000,
    }),
  }
}

function addMint(store, { mintId, fleetId, envName, metadata, session }) {
  store.setFact(mintId, 'fleet_id', fleetId)
  store.setFact(mintId, 'friendly_name', 'reader')
  store.setFact(mintId, 'env_name', envName)
  store.setFact(mintId, 'metadata', metadata)
  if (session) store.recordPreSpawnSession(mintId, session)
}

test('the attach CLI reads exact and environment-scoped targets from a read-only ledger', t => {
  const { directory, ledgerFile, run } = attachCli(t)
  const store = new MintStore(':memory:')
  let bytes
  try {
    addMint(store, { mintId: 'mint-reader', fleetId: 'fleet:reader', metadata: { envName: 'testing' }, session: 'fleet-reader' })
    addMint(store, { mintId: 'mint-preview', fleetId: 'fleet:preview', envName: 'preview', session: 'fleet-preview' })
    bytes = store.db.serialize()
  } finally {
    store.close()
  }
  writeFileSync(ledgerFile, bytes, { mode: 0o444 })
  const before = readdirSync(directory)
  for (const [name, envName, target] of [
    ['fleet:reader', 'preview', '=fleet-reader'],
    ['reader', 'testing', '=fleet-reader'],
    ['reader', 'preview', '=fleet-preview'],
  ]) {
    const result = run(name, envName)
    assert.equal(result.status, 0, result.stderr || result.error?.message)
    assert.equal(result.stdout.trim(), target)
  }
  assert.deepEqual(readFileSync(ledgerFile), bytes)
  assert.deepEqual(readdirSync(directory), before)
})

test('the attach CLI sees the original session recorded in the active WAL', t => {
  const { ledgerFile, run } = attachCli(t)
  const store = new MintStore(ledgerFile)
  try {
    store.db.pragma('wal_checkpoint(TRUNCATE)')
    const mainBytes = readFileSync(ledgerFile)
    addMint(store, { mintId: 'mint-reader', fleetId: 'fleet:reader', envName: 'testing', session: 'fleet-reader' })
    assert.deepEqual(readFileSync(ledgerFile), mainBytes)
    const walBytes = readFileSync(`${ledgerFile}-wal`)
    assert.ok(walBytes.length > 0)

    const result = run('fleet:reader')
    assert.equal(result.status, 0, result.stderr || result.error?.message)
    assert.equal(result.stdout.trim(), '=fleet-reader')
    assert.deepEqual(readFileSync(ledgerFile), mainBytes)
    assert.deepEqual(readFileSync(`${ledgerFile}-wal`), walBytes)
  } finally {
    store.close()
  }
})

test('the attach CLI leaves a missing ledger absent', t => {
  const { directory, run } = attachCli(t)
  const before = readdirSync(directory)
  const result = run('fleet:missing')
  assert.equal(result.status, 1, result.stderr || result.error?.message)
  assert.match(result.stderr, /No local agent found/)
  assert.deepEqual(readdirSync(directory), before)
})

async function attach({ name = 'reader', resolved = empty, candidates = [empty, bound], sessions = ['fleet-reader'] } = {}) {
  const calls = [], errors = [], exits = []
  const result = await attachToAgent(name, {
    openLedger: () => ({ resolve: () => resolved, getAllByFriendlyName: () => candidates, close() {} }),
    spawnSyncImpl: (_cmd, args) => {
      calls.push(args)
      return { status: args.includes('has-session') ? (sessions.includes(args.at(-1).slice(1)) ? 0 : 1) : 0 }
    },
    log: { error: message => errors.push(message) },
    exitImpl: code => exits.push(code),
  })
  return { result, calls, errors, exits }
}

test('a newer empty same-name mint does not hide a bound terminal', async () => {
  const { result, calls, exits } = await attach()
  assert.equal(result.ok, true)
  assert.equal(result.agent.fleetId, bound.fleetId)
  assert.ok(calls.some(args => args[0] === 'attach-session' && args.at(-1) === '=fleet-reader'))
  assert.deepEqual(exits, [0])
})

test('exact mint identifiers never fall through to another same-name agent', async () => {
  const { result, calls } = await attach({ name: empty.mintId })
  assert.equal(result.error, 'process-missing')
  assert.equal(calls.length, 0)
})

test('absent terminals, retired mints and other environments cannot supply the terminal', async () => {
  for (const candidate of [bound, { ...bound, envName: 'preview' }, { ...bound, processState: { ...bound.processState, retired: true } }]) {
    const { result, calls } = await attach({ candidates: [candidate], sessions: candidate === bound ? [] : ['fleet-reader'] })
    assert.equal(result.error, 'process-missing')
    assert.ok(!calls.some(args => args[0] === 'attach-session'))
  }
})

test('multiple bound terminals require an explicit fleet identifier', async () => {
  const other = { ...bound, mintId: 'mint-other', fleetId: 'fleet:other', processState: { tmux_session: 'fleet-reader-2' } }
  const { result, errors, calls } = await attach({ candidates: [bound, other], sessions: ['fleet-reader', 'fleet-reader-2'] })
  assert.equal(result.error, 'ambiguous-name')
  assert.match(errors[0], /fleet:bound.*fleet:other/)
  assert.ok(!calls.some(args => args[0] === 'attach-session'))
})

test('the directly recorded terminal keeps the existing attach path', async () => {
  const { result, calls } = await attach({ resolved: bound })
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map(args => args[0]), ['has-session', 'attach-session'])
})
