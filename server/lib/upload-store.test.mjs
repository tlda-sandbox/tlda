import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { copyAttachmentsToUploadDir } from './chat-attachment-store.mjs'
import { storeUpload } from './upload-store.mjs'

const withDir = run => {
  const root = mkdtempSync(join(tmpdir(), 'uploads-'))
  try { return run(join(root, 'uploads'), root) } finally { rmSync(root, { recursive: true, force: true }) }
}
const inode = path => statSync(path).ino
const files = dir => readdirSync(dir).filter(name => name !== '.by-content')

test('uploads with the same bytes keep their own names and share one copy', () => withDir(uploadDir => {
  const send = (fileName, text) => storeUpload({ uploadDir, fileName, body: Buffer.from(text) })
  const first = send('run.log', 'same')
  const again = send('run.log', 'same')
  const renamed = send('other.log', 'same')
  const changed = send('run.log', 'changed since')
  assert.equal(new Set([first, again, renamed, changed].map(u => u.path)).size, 4)
  assert.match(renamed.name, /^\d+-other\.log$/)
  assert.deepEqual([again, renamed].map(u => inode(u.path)), [inode(first.path), inode(first.path)])
  assert.notEqual(inode(changed.path), inode(first.path))
  assert.deepEqual([first, again, renamed, changed].map(u => readFileSync(u.path, 'utf8')), ['same', 'same', 'same', 'changed since'])
  assert.ok(lstatSync(again.path).isFile(), 'an upload is a file, not a link to one')
}))

test('deleting every upload of some bytes leaves none behind, and sending them again stores them', () => withDir(uploadDir => {
  const body = Buffer.from('private')
  const first = storeUpload({ uploadDir, fileName: 'a.txt', body })
  const second = storeUpload({ uploadDir, fileName: 'a.txt', body })
  rmSync(first.path)
  assert.equal(readFileSync(second.path, 'utf8'), 'private', 'the other upload still opens')
  rmSync(second.path)
  const index = join(uploadDir, '.by-content')
  assert.deepEqual(readdirSync(index).map(name => existsSync(join(index, name))), [false])
  const third = storeUpload({ uploadDir, fileName: 'a.txt', body })
  assert.equal(readFileSync(third.path, 'utf8'), 'private')
  assert.equal(inode(storeUpload({ uploadDir, fileName: 'a.txt', body }).path), inode(third.path))
}))

test('a damaged stored upload is not shared', () => withDir(uploadDir => {
  const first = storeUpload({ uploadDir, fileName: 'a.txt', body: Buffer.from('whole') })
  writeFileSync(first.path, 'who')
  const second = storeUpload({ uploadDir, fileName: 'a.txt', body: Buffer.from('whole') })
  assert.equal(readFileSync(second.path, 'utf8'), 'whole')
}))

test('uploads in the same millisecond never overwrite each other', t => withDir((uploadDir, root) => {
  t.mock.method(Date, 'now', () => 1798000000000)
  const one = storeUpload({ uploadDir, fileName: 'a.txt', body: Buffer.from('one') })
  storeUpload({ uploadDir, fileName: 'a.txt', body: Buffer.from('one') })
  const two = storeUpload({ uploadDir, fileName: 'a.txt', body: Buffer.from('two') })
  const from = join(root, 'a.txt')
  writeFileSync(from, 'three')
  const [copied] = copyAttachmentsToUploadDir([{ path: from }], uploadDir)
  assert.deepEqual([one.path, two.path, copied.path].map(path => readFileSync(path, 'utf8')), ['one', 'two', 'three'])
  assert.equal(copied.originalPath, from)
  assert.equal(files(uploadDir).length, 4)
}))

test('a file name cannot place an upload outside the upload directory', () => withDir((uploadDir, root) => {
  const { path } = storeUpload({ uploadDir, fileName: '../../escaped.txt', body: Buffer.from('x') })
  assert.ok(path.startsWith(`${uploadDir}/`))
  assert.deepEqual(readdirSync(root), ['uploads'])
}))
