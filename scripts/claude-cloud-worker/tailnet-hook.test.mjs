// The private repository line of the SessionStart hook, run with stand-ins for
// the tailnet programs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const hook = fileURLToPath(new URL('./tailnet-hook.sh', import.meta.url))

function start(t, env) {
  const bin = mkdtempSync(join(tmpdir(), 'tailnet-hook-'))
  t.after(() => rmSync(bin, { recursive: true, force: true }))
  for (const name of ['tailscale', 'tailscaled', 'node']) {
    writeFileSync(join(bin, name), '#!/bin/bash\nexit 0\n')
    chmodSync(join(bin, name), 0o755)
  }
  return spawnSync('bash', [hook], { encoding: 'utf8', timeout: 30_000,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin, CLAUDE_CODE_REMOTE: 'true', TS_AUTHKEY: 'stand-in', ...env } }).stdout
}

test('a session is told which private repository to use, even with the tailnet down', t => {
  const out = start(t, { TLDA_PRIVATE_REPO: 'example-org/private-work' })
  assert.match(out, /^tlda private repository: example-org\/private-work\. Push there, never to the public repository/)
  assert.match(out, /tlda tailnet: DOWN/)
})

test('without one, or with a value that is not owner/name, nothing is said about it', t => {
  assert.doesNotMatch(start(t, {}), /private repository/)
  assert.doesNotMatch(start(t, { TLDA_PRIVATE_REPO: 'https://example.com/x; echo hi' }), /private repository/)
  assert.doesNotMatch(start(t, { TLDA_PRIVATE_REPO: 'example-org/private-work', CLAUDE_CODE_REMOTE: 'false' }), /private repository/)
})
