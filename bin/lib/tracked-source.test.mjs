import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { trackedSourceFiles } from './tracked-source.mjs'

test('source is what Git lists and the disk still has, without ignored data', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tracked-source-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', root, ...args])
  const list = () => trackedSourceFiles({ root, roots: ['server'], match: /\.mjs$/ })
  mkdirSync(join(root, 'server/projects'), { recursive: true })
  for (const name of ['kept.mjs', 'deleted.mjs', 'projects/data.mjs']) writeFileSync(join(root, 'server', name), '')
  writeFileSync(join(root, '.gitignore'), 'server/projects/\n')
  git('init', '-q')
  git('add', '.')
  writeFileSync(join(root, 'server/new.mjs'), '')
  rmSync(join(root, 'server/deleted.mjs'))
  assert.deepEqual(list(), ['server/kept.mjs', 'server/new.mjs'])
  rmSync(join(root, 'server/kept.mjs'))
  rmSync(join(root, 'server/new.mjs'))
  assert.throws(list, /found no files matching/)
})
