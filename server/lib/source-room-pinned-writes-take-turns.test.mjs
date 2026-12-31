// Two edits to one paper, sent within a build of each other, were both made on
// the version that had neither. Both were answered as saved, the first was
// published, and the second was dropped. A write now goes on top of whatever is
// in the paper once the writes before it are in, or says why it did not go in.
//
// The queue here is a list the test moves by hand: a write is `pending` until
// the test publishes it, fails it, or lets another version in ahead of it.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSourceRoomDaemon, WRITE_WAIT_MS } from './source-room-daemon.mjs'

const sha = text => createHash('sha1').update(text).digest('hex')
const START = 'one\n\ntwo\n\nthree\n'
const until = async check => {
  for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)) }
  assert.fail(`never came true: ${check}`)
}

function paper(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-take-turns-'))
  const revisions = new Map(), rows = []
  let head = null
  const add = (text, parent) => {
    const revision = sha(`${revisions.size}:${text}`)
    revisions.set(revision, { text, parent })
    return revision
  }
  const repository = {
    head: async () => head,
    isAncestor: async (a, b) => { for (let at = b; at; at = revisions.get(at)?.parent) if (at === a) return true; return false },
    readManifest: async revision => [{ path: 'main.tex', mode: '100644', sha256: sha(revisions.get(revision).text) }],
    readBlobBytes: async blob => Buffer.from([...revisions.values()].find(item => sha(item.text) === blob).text),
    readCommitMeta: async () => ({ message: '', date: '2026-01-01' }),
  }
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: 'main.tex' }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => repository, listRevisionLifecycles: () => rows }),
    readClientSourceManifest: async () => ['main.tex'],
    serializedPublication: async (_project, operation) => operation(),
    gitSyncManagerForProject: () => ({
      bindSource() {}, sync: async () => {}, headChanged: async () => ({ ok: true }),
      standOnWorkBranch: async () => ({ ok: true }),
      submitRoomFiles: async (_project, { files, expectedRevision }) => {
        const revision = add(files[0].content.toString('utf8'), expectedRevision)
        rows.push({ project: 'paper', sourceRevision: revision, build: { state: 'pending' } })
        return { ok: true, status: 'SubmittedToBuildQueue', revision }
      },
    }),
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => { daemon.closeAll(); rmSync(root, { recursive: true, force: true }) })
  head = add(START, null)
  const settle = (revision, state) => { rows.find(row => row.sourceRevision === revision).build = { state } }
  return {
    daemon, rows,
    text: () => revisions.get(head).text,
    write: (content, expectedRevision = head, options) => daemon.submitFiles('paper', { files: [{ path: 'main.tex', content }], expectedRevision }, options),
    publish: revision => { head = revision; settle(revision, 'built') },
    fail: revision => settle(revision, 'build_failed'),
    // A checkout's save, published ahead of `passed`.
    overtake: (passed, content) => { head = add(content, head); settle(passed, 'superseded') },
  }
}

test('a write sent while another is building waits, and is not called saved on a version about to be replaced', async t => {
  const { daemon, rows, write, publish, text } = paper(t)
  const first = await write(START.replace('one', 'one, edited'))
  assert.equal(first.status, 202)
  let answer = null
  const second = write(START.replace('three', 'three, edited')).then(value => { answer = value })
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(answer, null, 'answered while the first was still building')
  assert.equal(rows.length, 1)
  publish(first.body.revision)
  await second
  // It was made on the version before the first edit, so it says so.
  assert.equal(answer.status, 409)
  assert.equal(answer.body.status, 'stale-base')

  assert.equal(await daemon.waitForWrites('paper'), true)
  const third = await write(text().replace('three', 'three, edited'))
  publish(third.body.revision)
  assert.equal(text(), 'one, edited\n\ntwo\n\nthree, edited\n')
})

test('when the write ahead fails to build, the one waiting goes in', async t => {
  const { write, publish, fail, text } = paper(t)
  const first = await write(START.replace('one', '\\broken'))
  const second = write(START.replace('three', 'three, edited'))
  fail(first.body.revision)
  const answer = await second
  assert.equal(answer.status, 202)
  publish(answer.body.revision)
  assert.equal(text(), START.replace('three', 'three, edited'))
})

test('a write that cannot wait any longer is refused with the reason, and writes nothing', async t => {
  const { rows, write } = paper(t)
  await write(START.replace('one', 'one, edited'))
  const answer = await write(START.replace('three', 'three, edited'), undefined, { waitMs: 0 })
  assert.equal(answer.status, 409)
  assert.match(answer.body.error, /still building, so nothing was written/)
  assert.equal(rows.length, 1)
})

test('a write another save got in ahead of is put on that save and sent again', async t => {
  const { rows, write, publish, overtake, text } = paper(t)
  const first = await write(START.replace('one', 'one, edited'))
  overtake(first.body.revision, START.replace('three', 'three, by an agent'))
  await until(() => rows.length === 2)
  publish(rows[1].sourceRevision)
  assert.equal(text(), 'one, edited\n\ntwo\n\nthree, by an agent\n')
})

test('nothing is written for a caller that has stopped listening', async t => {
  const { rows, write, publish } = paper(t)
  const first = await write(START.replace('one', 'one, edited'))
  let listening = true
  const second = write(START.replace('three', 'three, edited'), undefined, { gone: () => !listening })
  listening = false
  publish(first.body.revision)
  const answer = await second
  assert.equal(answer.body.ok, false)
  assert.equal(rows.length, 1)
})

test('the wait ends before the command line gives up on a request', () => assert.ok(WRITE_WAIT_MS <= 20_000))
