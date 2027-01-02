import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canvasLicense } from '../server/lib/classroom-reader-shell.mjs'

test('a class server takes its canvas license from daemon.yaml, or else from the file its release came with', t => {
  const dir = mkdtempSync(join(tmpdir(), 'canvas-license-')), file = join(dir, 'tldraw-license.txt')
  t.after(() => rmSync(dir, { recursive: true }))
  const warned = []
  t.mock.method(console, 'warn', line => warned.push(line))
  const noFile = () => { throw new Error('no daemon.yaml here') }

  assert.equal(canvasLicense(file, noFile), '')
  assert.match(warned[0], /homeworks open without their canvas: no daemon\.yaml here; .*tldraw-license\.txt/)
  writeFileSync(file, 'made-up-key\n')
  assert.equal(canvasLicense(file, noFile), 'made-up-key')
  assert.equal(canvasLicense(file, () => ({ licenseKey: '' })), 'made-up-key')
  assert.equal(canvasLicense(file, () => ({ licenseKey: 'its own' })), 'its own')
  assert.equal(warned.length, 1)
})
