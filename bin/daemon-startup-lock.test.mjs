import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { acquireSingletonLock, daemonSingletonLockPath } from '../agent-runtime/singleton-lock.mjs'

// Run the actual startup path. Stop at the second progress read, before any
// connection or watcher starts. A new daemon must see the previous owner's
// final save, including an unrelated session in the same cursor map.
const observeStartup = `
  import fs from 'node:fs'
  import { join } from 'node:path'
  const dir = process.env.TLDA_CONFIG_DIR
  const cursor = join(dir, 'daemon-cursors.test.json')
  const history = join(dir, 'daemon-muse-history.test.json')
  const read = fs.readFileSync
  fs.readFileSync = function (file, ...args) {
    const data = read.call(this, file, ...args)
    if (file === cursor) fs.writeSync(1, 'cursor offset ' + JSON.parse(data).other.offset + '\\n')
    if (file === history) {
      fs.writeSync(1, 'read Muse progress\\n')
      process.exit(0)
    }
    return data
  }
  await import('./bin/fleet-daemon.mjs')
`

function boot(dir) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', observeStartup], {
    cwd: new URL('..', import.meta.url),
    env: {
      PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TSX_DISABLE_CACHE: '1',
      TLDA_CONFIG_DIR: dir, PROJECTS_DIR: join(dir, 'projects'),
      TLDA_ENV: 'test', TLDA_DEV_DAEMON: 'http://127.0.0.1:9',
    },
    encoding: 'utf8', timeout: 20000,
  })
  if (result.error) throw result.error
  return { status: result.status, output: result.stdout + result.stderr }
}

test('a competing daemon refuses before reading shared progress, then reads the final saved offset', t => {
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
  try {
    const blocked = boot(dir)
    assert.equal(blocked.status, 1, blocked.output)
    assert.match(blocked.output, /refusing to start — environment lock/, blocked.output)
    assert.doesNotMatch(blocked.output, /cursor offset|read Muse progress/)
    save(200)
  } finally {
    closeSync(lock.fd)
    // The portable fallback tracks this test process by PID until it exits.
    if (process.platform !== 'darwin') rmSync(lockPath)
  }
  const admitted = boot(dir)
  assert.equal(admitted.status, 0, admitted.output)
  assert.match(admitted.output, /cursor offset 200/)
  assert.match(admitted.output, /read Muse progress/)
})
