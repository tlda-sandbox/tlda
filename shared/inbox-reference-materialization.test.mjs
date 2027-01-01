import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { materializeAttachmentBytes, readerFetchAttachment, sha256Buffer } from './inbox-reference-materialization.mjs'

function setup(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'tlda-materialization-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bytes = Buffer.from('verified attachment\n')
  return { root, bytes, eventId: 7, eventTimestamp: '2026-09-01T23:59:59.000Z',
    attachmentId: 0, sourceAgent: 'fleet:sender', name: 'proof.txt',
    expectedSize: bytes.length, expectedSha256: sha256Buffer(bytes) }
}

test('event date fixes the path and an existing verified file is not rewritten', async t => {
  const input = setup(t)
  const first = await materializeAttachmentBytes(input)
  assert.equal(first.path, join(input.root, 'fleet:sender', '2026-09-01', 'event-7', '@0', 'proof.txt'))
  const stamp = fs.statSync(first.path)
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('must not rewrite') })
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-03T00:00:01Z') })
  assert.deepEqual(await materializeAttachmentBytes(input), first)
  assert.equal(fs.statSync(first.path).mtimeMs, stamp.mtimeMs)
})

for (const names of [['main.tex', 'main.tex'], ['field notes.tex', 'field+notes.tex']]) test(
  `attachments named ${names.join(' and ')} retain their own bytes and paths`, async t => {
    const input = setup(t)
    const first = await materializeAttachmentBytes({ ...input, name: names[0] })
    const bytes = Buffer.from('a different attachment\n')
    const secondAtt = { id: 1, name: names[1], url: '/api/file', sha256: sha256Buffer(bytes), size: bytes.length }
    const readerFetch = () => readerFetchAttachment(secondAtt, { state: 'skipped', reader_fetch: true }, {
      ...input, serverUrl: 'https://fleet.example', fetcher,
    })
    const fetcher = t.mock.fn(async () => new Response(bytes))
    const second = await readerFetch()
    assert.equal(second.error, undefined)
    assert.notEqual(first.path, second.path)
    assert.equal(basename(first.path), basename(second.path))
    assert.deepEqual(fs.readFileSync(first.path), input.bytes)
    assert.deepEqual(fs.readFileSync(second.path), bytes)
    assert.deepEqual(await readerFetch(), second)
    assert.equal(fetcher.mock.callCount(), 1)
    const replay = await materializeAttachmentBytes({
      ...input, attachmentId: 1, name: names[1], bytes, expectedSize: bytes.length, expectedSha256: secondAtt.sha256,
    })
    assert.deepEqual(replay, second)
  },
)

test('an attachment without an id uses its verified content hash for the directory', async t => {
  const input = { ...setup(t), attachmentId: undefined }
  const result = await materializeAttachmentBytes(input)
  assert.equal(result.path, join(input.root, 'fleet:sender', '2026-09-01', 'event-7', `@sha256-${input.expectedSha256.slice(0, 16)}`, 'proof.txt'))
  assert.deepEqual(fs.readFileSync(result.path), input.bytes)
})

test('a legacy reader can keep writing a numeric filename beside a new attachment directory', async t => {
  const input = setup(t)
  const event = join(input.root, 'fleet:sender', '2026-09-01', 'event-7')
  const old = join(event, '0')
  fs.mkdirSync(event, { recursive: true })
  fs.writeFileSync(old, 'legacy bytes')
  const result = await materializeAttachmentBytes({ ...input, name: '0' })
  assert.equal(result.path, join(event, '@0', '0'))
  assert.deepEqual(fs.readFileSync(result.path), input.bytes)
  assert.equal(fs.readFileSync(old, 'utf8'), 'legacy bytes')
  fs.writeFileSync(old, 'another legacy write')
  assert.deepEqual(fs.readFileSync(result.path), input.bytes)
})

test('an expired upload can be recovered from its verified legacy cache without moving it', async t => {
  const input = setup(t)
  const event = join(input.root, 'fleet:sender', '2026-09-01', 'event-7')
  const old = join(event, input.name)
  fs.mkdirSync(event, { recursive: true })
  fs.writeFileSync(old, input.bytes)
  const fetcher = t.mock.fn(async () => new Response(null, { status: 404 }))
  const read = (id, sha256) => readerFetchAttachment({
    id, name: input.name, url: '/api/file', sha256, size: input.bytes.length,
  }, { state: 'skipped', reader_fetch: true }, { ...input, serverUrl: 'https://fleet.example', fetcher })
  const unrelated = await read(1, sha256Buffer(Buffer.alloc(input.bytes.length)))
  assert.match(unrelated.error, /HTTP 404/)
  const result = await read(0, input.expectedSha256)
  assert.equal(result.path, join(event, '@0', input.name))
  assert.equal(fetcher.mock.callCount(), 1)
  assert.deepEqual(fs.readFileSync(result.path), input.bytes)
  assert.deepEqual(fs.readFileSync(old), input.bytes)
})

for (const corrupt of ['short', 'same-size']) test(`readback detects ${corrupt} corruption and removes the destination`, async t => {
  const input = setup(t)
  const rename = fs.renameSync
  let destination
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to)
    destination = to
    fs.writeFileSync(to, corrupt === 'short' ? 'x' : Buffer.alloc(input.bytes.length, 120))
  })
  await assert.rejects(materializeAttachmentBytes(input), /readback mismatch after rename/)
  assert.equal(fs.existsSync(destination), false)
})

test('missing event timestamp retains the current-date path during sender rollout', async t => {
  const input = { ...setup(t), eventTimestamp: undefined }
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-03T00:00:01Z') })
  const result = await materializeAttachmentBytes(input)
  assert.equal(result.path, join(input.root, 'fleet:sender', '2026-09-03', 'event-7', '@0', 'proof.txt'))
  assert.deepEqual(fs.readFileSync(result.path), input.bytes)
})
