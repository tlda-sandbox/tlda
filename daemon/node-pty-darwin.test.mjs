import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

// A PTY master can stay open after the child and its slave have disappeared.
// Count this process's descriptors, including masters with no attached process.
function masters() {
  const files = execFileSync('/usr/sbin/lsof', ['-nP', '-p', String(process.pid), '-Fn'], { encoding: 'utf8' })
  return files.split('\n').filter(line => line === 'n/dev/ptmx').length
}

test('50 Mac terminal sessions release their PTY masters', { skip: process.platform !== 'darwin', timeout: 60_000 }, async t => {
  const { spawn } = await import('node-pty')
  const before = masters()
  for (let i = 0; i < 50; i++) {
    const terminal = spawn('/bin/cat', [], { env: { PATH: '/usr/bin:/bin' } })
    const exited = new Promise(resolve => terminal.onExit(resolve))
    try {
      const ready = new Promise(resolve => terminal.onData(resolve))
      terminal.write('ready\r')
      assert.equal(typeof await Promise.race([ready, exited]), 'string')
      if (i === 0) assert.equal(masters(), before + 1, 'one open terminal has exactly one master')
      if (i % 3 === 0) terminal.write('\x04')
      else if (i % 3 === 1) terminal.kill()
      else terminal.destroy()
      await exited
    } finally {
      terminal.destroy()
    }
  }
  const after = masters()
  t.diagnostic(`PTY masters before and after 50 sessions: ${before} → ${after}`)
  assert.equal(after, before)
})
