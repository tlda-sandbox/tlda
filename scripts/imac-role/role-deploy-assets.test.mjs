import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync, gunzipSync } from 'node:zlib'
import vm from 'node:vm'
import express from 'express'
import ts from 'typescript'
import { precompressedAssets } from '../../server/lib/app-assets.mjs'

const source = fs.readFileSync(new URL('./role-deploy.mjs', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('role-deploy.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
const pick = name => parsed.statements.find(node =>
  (ts.isFunctionDeclaration(node) && node.name?.text === name)
  || (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => d.name.getText(parsed) === name)))
const context = vm.createContext({ ...fs, join, Date })
vm.runInContext([pick('CARRIED_ASSET_MAX_AGE_MS'), pick('carryPreviousAssets')].map(node => node.getText(parsed)).join('\n') + '\nthis.carry = carryPreviousAssets', context)

function assetTrees(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'role-assets-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const prev = join(root, 'prev/assets'), next = join(root, 'next/assets')
  fs.mkdirSync(prev, { recursive: true }); fs.mkdirSync(next, { recursive: true })
  return { prev, next }
}

test('a deploy copies recent unhashed assets and preserves the candidate, excluding maps and expired files', t => {
  const { prev, next } = assetTrees(t)
  const now = Date.now()
  fs.writeFileSync(join(prev, 'app-OLD.js'), 'old app')
  fs.writeFileSync(join(prev, 'app-OLD.js.gz'), gzipSync('old app'))
  fs.writeFileSync(join(prev, 'app-OLD.js.map'), '{"version":3}')
  fs.writeFileSync(join(prev, 'app-OLD.js.map.gz'), 'gz-map')
  fs.writeFileSync(join(prev, 'xterm-OLD.js'), 'old xterm')
  fs.writeFileSync(join(prev, 'shared-SAME.js'), 'previous bytes')
  fs.writeFileSync(join(prev, 'ancient-GONE.js'), 'too old')
  const ancient = new Date(now - 8 * 24 * 60 * 60 * 1000)
  fs.utimesSync(join(prev, 'ancient-GONE.js'), ancient, ancient)
  fs.writeFileSync(join(next, 'app-NEW.js'), 'new app')
  fs.writeFileSync(join(next, 'shared-SAME.js'), 'candidate bytes')

  assert.equal(context.carry(prev, next, now), 3)
  assert.equal(fs.readFileSync(join(next, 'xterm-OLD.js'), 'utf8'), 'old xterm')
  assert.equal(fs.readFileSync(join(next, 'app-OLD.js'), 'utf8'), 'old app')
  assert.equal(fs.readFileSync(join(next, 'shared-SAME.js'), 'utf8'), 'candidate bytes')
  assert.ok(!fs.existsSync(join(next, 'app-OLD.js.map')), 'source maps are archived per build, not carried')
  assert.ok(!fs.existsSync(join(next, 'app-OLD.js.map.gz')), 'gzipped source maps are not carried')
  assert.ok(!fs.existsSync(join(next, 'ancient-GONE.js')))
  assert.notEqual(fs.statSync(join(next, 'app-OLD.js')).ino, fs.statSync(join(prev, 'app-OLD.js')).ino)
  assert.notEqual(fs.statSync(join(next, 'app-OLD.js.gz')).ino, fs.statSync(join(prev, 'app-OLD.js.gz')).ino)
  assert.equal(gunzipSync(fs.readFileSync(join(next, 'app-OLD.js.gz'))).toString(), 'old app')
  assert.equal(Math.round(fs.statSync(join(next, 'app-OLD.js')).mtimeMs), Math.round(fs.statSync(join(prev, 'app-OLD.js')).mtimeMs), 'a carried file keeps its age')
})

test('retired hashed assets and fresh gzip sidecars keep their bytes and expire at their original age', t => {
  const { prev, next } = assetTrees(t)
  const name = 'bundle-Abcd1234.js'
  const now = Date.UTC(2026, 11, 21)
  const ageLimit = 7 * 24 * 60 * 60 * 1000
  const built = new Date(now - ageLimit)
  const original = Buffer.from('export const oldTab = true;\n')
  fs.writeFileSync(join(prev, name), original)
  fs.writeFileSync(join(prev, `${name}.gz`), gzipSync(original))
  for (const file of [name, `${name}.gz`]) fs.utimesSync(join(prev, file), built, built)

  assert.equal(context.carry(prev, next, now), 2)
  for (const file of [name, `${name}.gz`]) {
    const before = fs.statSync(join(prev, file))
    const after = fs.statSync(join(next, file))
    assert.equal(after.ino, before.ino)
    assert.equal(after.nlink, 2)
    assert.equal(after.mtimeMs, built.getTime())
  }
  assert.deepEqual(fs.readFileSync(join(next, name)), original)
  assert.deepEqual(gunzipSync(fs.readFileSync(join(next, `${name}.gz`))), original)

  const later = join(dirname(next), 'later')
  fs.mkdirSync(later)
  assert.equal(context.carry(next, later, now + 1), 0)
  assert.deepEqual(fs.readdirSync(later), [])
})

test('a carry leaves candidate entries intact and skips symlinks, stale gzip and orphan gzip', t => {
  const { prev, next } = assetTrees(t)
  const now = Date.now()
  const name = 'bundle-0123AbCd.js'
  const orphan = 'orphan-0123AbCd.js.gz'
  const candidateGzipOnly = 'candidate-0123AbCd.js'
  const existing = join(next, 'existing-0123AbCd.js')
  fs.writeFileSync(join(prev, name), 'old plain')
  fs.writeFileSync(join(prev, `${name}.gz`), gzipSync('old plain'))
  fs.writeFileSync(join(prev, orphan), gzipSync('no local original'))
  fs.writeFileSync(join(prev, 'existing-0123AbCd.js'), 'served old copy')
  fs.writeFileSync(join(prev, candidateGzipOnly), 'old plain')
  const candidateGzip = gzipSync('candidate plain')
  fs.writeFileSync(join(next, `${candidateGzipOnly}.gz`), candidateGzip)
  fs.utimesSync(join(prev, `${name}.gz`), new Date(now - 10000), new Date(now - 10000))
  fs.symlinkSync(name, join(prev, 'alias-0123AbCd.js'))
  fs.symlinkSync('unavailable.js', existing)

  assert.equal(context.carry(prev, next, now), 1)
  assert.equal(fs.readFileSync(join(next, name), 'utf8'), 'old plain')
  assert.equal(fs.readlinkSync(existing), 'unavailable.js')
  for (const file of [orphan, `${name}.gz`, 'alias-0123AbCd.js', candidateGzipOnly]) {
    assert.equal(fs.lstatSync(join(next, file), { throwIfNoEntry: false }), undefined)
  }
  assert.deepEqual(fs.readFileSync(join(next, `${candidateGzipOnly}.gz`)), candidateGzip)
})

test('a candidate plain asset never picks up the retired gzip of the same length and timestamp', async t => {
  const { prev, next } = assetTrees(t)
  const name = 'bundle-0123AbCd.js'
  const earlier = 'export const version = "old";\n'
  const current = 'export const version = "new";\n'
  const now = Date.UTC(2026, 11, 21)
  const built = new Date(now)
  const oldGzip = join(prev, `${name}.gz`)
  const candidatePlain = join(next, name)
  const candidateGzip = join(next, `${name}.gz`)
  fs.writeFileSync(join(prev, name), earlier)
  fs.writeFileSync(oldGzip, gzipSync(earlier))
  fs.writeFileSync(candidatePlain, current)
  for (const path of [join(prev, name), oldGzip, candidatePlain]) fs.utimesSync(path, built, built)
  assert.equal(Buffer.byteLength(earlier), Buffer.byteLength(current))

  const app = express()
  app.use(precompressedAssets(dirname(next)))
  app.use(express.static(dirname(next)))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const get = () => fetch(`http://127.0.0.1:${server.address().port}/assets/${name}`, { headers: { 'accept-encoding': 'gzip' } })

  // Recreate the incorrect pair to confirm the serving middleware would use it.
  fs.linkSync(oldGzip, candidateGzip)
  const mixed = await get()
  assert.equal(mixed.status, 200)
  assert.equal(mixed.headers.get('content-encoding'), 'gzip')
  assert.equal(await mixed.text(), earlier)
  fs.unlinkSync(candidateGzip)

  assert.equal(context.carry(prev, next, now), 0)
  assert.equal(fs.existsSync(candidateGzip), false)
  const served = await get()
  assert.equal(served.status, 200)
  assert.equal(served.headers.get('content-encoding'), null)
  assert.equal(await served.text(), current)
})
