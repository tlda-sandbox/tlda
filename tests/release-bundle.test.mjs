import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const wrapper = fileURLToPath(new URL('../bin/with-release-bundle.sh', import.meta.url))

test('a check owns only the archive it creates, on success and failure', t => {
  const stage = mkdtempSync(join(tmpdir(), 'check staging-'))
  t.after(() => rmSync(stage, { recursive: true, force: true }))
  const bundle = join(stage, 'app.tar.gz')
  const evidence = join(stage, 'results')
  // Some hosts move files to Trash on rm. A missing path alone would pass.
  writeFileSync(join(stage, 'rm'), '#!/usr/bin/env bash\nmv "${!#}" "${!#}.trashed"\n', { mode: 0o755 })
  const run = (revision, status) => spawnSync('bash', [
    wrapper, stage, revision, 'bash', '-ec',
    'tar -tzf "$1" > "$2" && exit "$3"', 'check', bundle, evidence, String(status),
  ], { encoding: 'utf8', env: { ...process.env, PATH: `${stage}:${process.env.PATH}` } })
  for (const status of [0, 17]) {
    const result = run('HEAD:tests/release-checks', status)
    assert.equal(result.status, status, result.stderr)
    assert.match(readFileSync(evidence, 'utf8'), /^run\.sh$/m)
    assert.equal(existsSync(bundle), false)
    assert.equal(existsSync(bundle + '.trashed'), false)
  }
  assert.notEqual(run('HEAD:missing-check-tree', 0).status, 0)
  assert.equal(existsSync(bundle), false)
  assert.equal(existsSync(bundle + '.trashed'), false)
  writeFileSync(bundle, 'another round')
  assert.notEqual(run('HEAD:tests/release-checks', 0).status, 0)
  assert.equal(readFileSync(bundle, 'utf8'), 'another round')
})
