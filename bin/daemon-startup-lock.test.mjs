import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { acquireSingletonLock, daemonSingletonLockPath } from '../agent-runtime/singleton-lock.mjs'

// Run the actual startup path. A new daemon refuses while another holds the
// environment. The part that reads and saves the progress files waits until the
// last one of it has ended, so it sees the final save, including an unrelated
// session in the same cursor map.
const observeReads = `
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  import { join } from 'node:path'
  const dir = process.env.TLDA_CONFIG_DIR
  const read = fs.readFileSync
  fs.readFileSync = function (file, ...args) {
    const data = read.call(this, file, ...args)
    if (file === join(dir, 'daemon-cursors.test.json')) fs.writeSync(1, 'cursor offset ' + JSON.parse(data).other.offset + '\\n')
    if (file === join(dir, 'daemon-muse-history.test.json')) { fs.writeSync(1, 'read Muse progress\\n'); process.exit(0) }
    return data
  }
  syncBuiltinESMExports()
`
const environment = dir => ({
  PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TSX_DISABLE_CACHE: '1',
  TLDA_CONFIG_DIR: dir, PROJECTS_DIR: join(dir, 'projects'),
  TLDA_ENV: 'test', TLDA_DEV_DAEMON: 'http://127.0.0.1:9',
})
const root = new URL('..', import.meta.url)
const preload = `data:text/javascript,${encodeURIComponent(observeReads)}`

test('a competing daemon refuses before reading shared progress, then reads the final saved offset', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'projects'))
  writeFileSync(join(dir, 'daemon.yaml'), `machineId: example
tmuxSocket: startup-test-${process.pid}
environments:
  default: test
  values:
    test:
      database: http://127.0.0.1:9
      store: http://127.0.0.1:9
      licenseKey: ""
`)
  const save = offset => writeFileSync(join(dir, 'daemon-cursors.test.json'), JSON.stringify({ other: { offset } }))
  save(100)
  writeFileSync(join(dir, 'daemon-muse-history.test.json'), '{}')
  const lockPath = daemonSingletonLockPath({ configDir: dir, origin: 'example:test' })
  const lock = acquireSingletonLock({ lockPath, installPath: process.execPath })
  assert.ok(lock.ok)
  // The portable fallback tracks this test process by PID until it exits.
  const release = ({ fd }, file) => { closeSync(fd); if (process.platform !== 'darwin') rmSync(file) }
  const blocked = spawnSync(process.execPath, ['--import', preload, 'bin/fleet-daemon.mjs'], { cwd: root, env: environment(dir), encoding: 'utf8', timeout: 20000 })
  release(lock, lockPath)
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr)
  assert.match(blocked.stderr, /refusing to start — environment lock/)
  assert.doesNotMatch(blocked.stdout, /cursor offset|read Muse progress/)

  const partLock = join(dir, 'fleet-agents.test.lock')
  const earlier = acquireSingletonLock({ lockPath: partLock, installPath: process.execPath })
  assert.ok(earlier.ok)
  const part = fork(new URL('../daemon/agents-process.mjs', import.meta.url), { cwd: root, env: environment(dir), execArgv: ['--import', preload], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  t.after(() => part.kill('SIGKILL'))
  let output = ''
  for (const stream of [part.stdout, part.stderr]) stream.setEncoding('utf8').on('data', text => { output += text })
  const ended = new Promise(resolve => part.once('exit', resolve))
  part.send({ start: { name: 'agents', daemonKey: 'example:test', server: 'http://127.0.0.1:9', token: null, bootId: 1, lockFile: partLock, bufferFile: join(dir, 'buffer.sqlite'), executionsFile: join(dir, 'executions.sqlite') } })
  for (const end = Date.now() + 15_000; !/waiting for the previous process/.test(output);) {
    assert.ok(Date.now() < end, output)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.doesNotMatch(output, /cursor offset|read Muse progress/)
  save(200)
  release(earlier, partLock)
  assert.equal(await ended, 0, output)
  assert.match(output, /cursor offset 200/)
  assert.match(output, /read Muse progress/)
})
