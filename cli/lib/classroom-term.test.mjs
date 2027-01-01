import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import pty from 'node-pty'
import { runTermCommand } from './classroom-term.mjs'
import { DatabaseSync } from 'node:sqlite'
import { ClassroomStore } from '../../server/lib/classroom-store.mjs'
import { createClassroomSubmissionFiles } from '../../server/lib/classroom-submission-files.mjs'

const cli = fileURLToPath(new URL('../tlda.mjs', import.meta.url))
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TLDA_')))
function run(...args) {
  const result = spawnSync(process.execPath, [cli, 'classroom', ...args], { encoding: 'utf8', env })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
function refused(pattern, ...args) {
  const result = spawnSync(process.execPath, [cli, 'classroom', ...args], { encoding: 'utf8', env })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, pattern)
}
function confirm(root, answer) {
  return new Promise((resolve, reject) => {
    const term = pty.spawn(process.execPath, [cli, 'classroom', 'purge', root], { env })
    let text = '', sent = false
    const timeout = setTimeout(() => { term.kill(); reject(new Error(text)) }, 180000)
    term.onData(chunk => {
      text += chunk
      if (!sent && text.includes('permanently remove this entire term')) {
        sent = true
        term.write(answer + '\r')
      }
    })
    term.onExit(({ exitCode }) => { clearTimeout(timeout); resolve({ exitCode, text }) })
  })
}

test('one local term, verified nightly copies, a restore and a terminal-only purge', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'classroom-term-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'example27'), extra = join(base, 'external', 'example27')
  const destination = join(base, 'restored')
  for (const path of [extra, destination, ...['logs', 'files', 'rooms', 'backups'].map(name => join(root, name))]) {
    fs.mkdirSync(path, { recursive: true })
  }
  fs.writeFileSync(join(root, 'backup-roots.json'), JSON.stringify([extra]))
  const file = (name, data) => {
    const path = join(root, name)
    fs.mkdirSync(join(path, '..'), { recursive: true })
    fs.writeFileSync(path, data)
  }
  file('rooms/overlay/sync-snapshot.json', 'ink')
  file('rooms/overlay/changelog.jsonl.gz', 'history')
  file('files/classroom-drafts/one/draft.git/HEAD', 'draft')
  file('files/doc/recordings/one.json', '{}')
  file('files/doc/recordings/one.webm', 'audio')
  file('files/.pictures/portrait.jpg', 'processed picture')
  file('logs/app.log', 'diagnostic')
  for (const parent of ['', 'backups/', 'files/doc/', 'rooms/']) file(parent + '.DS_Store', 'Finder')
  file('backups/.night-a1b2C3/files/interrupted', 'partial')
  file('backups/.night-keep/unrelated', 'preserve')
  const db = join(root, 'classroom.db')
  const store = new ClassroomStore(db)
  const person = { courseId: 'mock', principalType: 'student', principalId: 'a' }
  for (const id of ['mock', 'second']) store.upsertCourse({ id, title: 'Example', preferredName: 'Example' })
  store.upsertStudent({ id: 'a', courseId: 'mock', displayName: 'InventedPerson', enrollmentToken: 'mock-token' })
  store.savePasskey({ ...person, userHandle: 'u', credentialId: 'id', rpId: 'example.org', publicKeyJwk: {}, alg: -7 })
  const received = createClassroomSubmissionFiles(key => join(root, 'files', key))
  const archive = await received.save('doc', Buffer.from('hand-in'))
  const work = { assignmentId: 'example', studentId: 'a' }
  store.submit({ ...work, contentRef: 'doc', archiveFile: archive })
  // One that still needs sorting is kept, copied and cleared like any other.
  store.keepOddHandIn({ ...work, assignmentId: 'unknown', contentRef: 'odd', archiveFile: await received.save('odd', Buffer.from('odd')), sha256: 'x', problem: 'No homework has this name.' })
  store.addFeedback({ ...work, title: 'Mark', text: 'Received' })
  refused(/closed|Open by PID/, 'purge', root, '--dry-run')
  refused(/Unexpected backup entry/, 'backup', root)
  assert.equal(fs.existsSync(join(root, 'backups/.night-a1b2C3')), false)
  assert.equal(fs.readFileSync(join(root, 'backups/.night-keep/unrelated'), 'utf8'), 'preserve')
  fs.rmSync(join(root, 'backups/.night-keep'), { recursive: true })
  run('backup', root)
  store.close()
  const day = fs.readdirSync(extra)[0]
  const night = join(root, 'backups', day)
  assert.equal(fs.readdirSync(night, { recursive: true }).some(name => name.endsWith('.DS_Store')), false)
  fs.writeFileSync(join(night, '.DS_Store'), 'Finder')
  assert.equal(JSON.parse(fs.readFileSync(join(night, 'checksums.json'))).counts.handIns, 2)
  assert.equal(fs.statSync(root).mode & 0o777, 0o700)
  assert.equal(fs.existsSync(join(night, 'logs')), false)
  file('rooms/overlay/sync-snapshot.json', 'changed')
  assert.equal(fs.readFileSync(join(night, 'rooms/overlay/sync-snapshot.json'), 'utf8'), 'ink')
  assert.match(run('restore', night, destination), /verified/)
  assert.equal(fs.readFileSync(join(destination, 'files/doc/received', archive), 'utf8'), 'hand-in')
  assert.equal(fs.readFileSync(join(destination, 'files/.pictures/portrait.jpg'), 'utf8'), 'processed picture')
  refused(/empty/, 'restore', night, destination)
  fs.writeFileSync(join(extra, day, 'files/doc/recordings/one.webm'), 'other')
  const empty = join(base, 'empty')
  fs.mkdirSync(empty)
  refused(/checksums differ/, 'restore', join(extra, day), empty)
  assert.deepEqual(fs.readdirSync(empty), [])
  fs.renameSync(extra, extra + '-offline')
  refused(/ENOENT/, 'purge', root, '--dry-run')
  refused(/ENOENT/, 'backup', root)
  assert.ok(fs.existsSync(night))
  fs.renameSync(extra + '-offline', extra)
  const status = join(base, 'backup-status.jsonl')
  assert.equal(fs.statSync(status).mode & 0o777, 0o644)
  const lines = fs.readFileSync(status, 'utf8')
  assert.doesNotMatch(lines, /InventedPerson|overlay|\.webm|example|mock/)
  assert.deepEqual(lines.trim().split('\n').map(line => JSON.parse(line).ok), [false, true, false])
  // Thirty previous nights. Even when the local copy can be made, a failure
  // on the second destination must not prune the oldest.
  const local = join(root, 'backups')
  fs.renameSync(night, join(local, '2000-01-01'))
  for (let n = 2; n <= 30; n++) {
    fs.cpSync(join(local, '2000-01-01'), join(local, '2000-01-' + String(n).padStart(2, '0')), { recursive: true })
  }
  refused(/already exists/, 'backup', root)
  assert.equal(fs.readdirSync(local).filter(name => !name.startsWith('.')).length, 30)
  fs.renameSync(join(extra, day), join(extra, '2000-01-01'))
  run('backup', root)
  assert.equal(fs.readdirSync(local).filter(name => !name.startsWith('.')).length, 30)
  assert.ok(fs.existsSync(night))
  assert.ok(!fs.existsSync(join(local, '2000-01-01')))
  const link = join(root, 'files/link')
  fs.symlinkSync(destination, link)
  refused(/Link.*restored/, 'purge', root, '--dry-run')
  fs.unlinkSync(link)
  const change = (sql, ...values) => { const raw = new DatabaseSync(db); raw.prepare(sql).run(...values); raw.close() }
  change("UPDATE submissions SET archive_file='../elsewhere'")
  refused(/submissions.archive_file.*elsewhere/, 'purge', root, '--dry-run')
  change('UPDATE submissions SET archive_file=?', archive)
  const before = fs.readdirSync(root, { recursive: true })
  const output = run('purge', root, '--dry-run')
  for (const category of ['students', 'marks', 'drafts', 'passkeys', 'inkSnapshots', 'histories', 'recordings', 'logFiles']) {
    assert.ok(output.includes(category + ': 1'), output)
  }
  assert.match(output, /courses: 2/)
  assert.match(output, /handIns: 2/)
  assert.match(output, /backups: 32/)
  refused(/terminal/, 'purge', root)
  const wrong = await confirm(root, 'other')
  assert.match(wrong.text, /did not match/)
  assert.deepEqual(fs.readdirSync(root, { recursive: true }), before)
  const done = await confirm(root, 'example27')
  assert.equal(done.exitCode, 0, done.text)
  assert.equal(fs.existsSync(root), false)
  assert.equal(fs.existsSync(extra), false)
  assert.ok(fs.existsSync(join(destination, 'classroom.db')))
})

test('backup retries a disappearing file, then verifies the copied bytes while saves continue', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'classroom-retry-')))
  const mask = process.umask()
  t.after(() => { process.umask(mask); fs.rmSync(base, { recursive: true, force: true }) })
  const root = join(base, 'example')
  for (const dir of ['files', 'rooms', 'logs', 'backups']) fs.mkdirSync(join(root, dir), { recursive: true })
  fs.writeFileSync(join(root, 'backup-roots.json'), '[]')
  new ClassroomStore(join(root, 'classroom.db')).close()
  const live = join(root, 'files', 'draft')
  fs.writeFileSync(live, 'before')
  const copy = fs.copyFileSync
  let calls = 0
  t.mock.method(fs, 'copyFileSync', (source, target, flags) => {
    assert.equal(source, live)
    if (++calls < 3) throw Object.assign(new Error('File replaced during save'), { code: 'ENOENT' })
    copy(source, target, flags)
    fs.writeFileSync(live, 'after')
  })
  await runTermCommand('backup', [root])
  const nights = join(root, 'backups')
  assert.equal(calls, 3)
  assert.equal(fs.readdirSync(nights).length, 1)
  assert.equal(fs.readFileSync(join(nights, fs.readdirSync(nights)[0], 'files/draft'), 'utf8'), 'before')
  assert.equal(fs.readFileSync(live, 'utf8'), 'after')
})
