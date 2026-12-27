import assert from 'node:assert/strict'
import { spawn as spawnChild } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { launchMintProcess } from '../index.mjs'
import { managedMcpCommand } from '../../shared/managed-mcp.mjs'
import { agyRecordedDirectory, followAgyConversationDirectory, withAgyRecordedDirectory } from './agy-conversation-directory.mjs'

const ID = '4357761b-eb32-40bc-ad6f-8f2938428bd5'
const varint = n => n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))]
const field = (number, value) => Buffer.concat([Buffer.from([...varint(number * 8 + 2), ...varint(Buffer.byteLength(value))]), Buffer.from(value)])
const url = directory => pathToFileURL(directory).href

// The shape agy 1.6.1 writes for a fleet launch: the project, then the bundle.
function record(directory, bundle, { root = directory, listed = directory } = {}) {
  return Buffer.concat([
    field(1, Buffer.concat([
      field(1, url(directory)), ...(root ? [field(2, url(root))] : []),
      field(3, Buffer.concat([field(1, 'origin-id'), field(2, `https://example.org${directory}`)])), field(4, 'tlda/paper'),
    ])),
    field(1, Buffer.concat([field(1, url(bundle)), field(3, '')])),
    field(2, Buffer.from([8, 0x80, 0xa9, 0xb7, 0xd9, 6, 16, 1])),
    field(3, 'trajectory'), field(6, ID), field(7, url(listed)), field(7, url(bundle)),
    field(15, Buffer.from([0x0d, 1, 2, 3, 4, 0x11, 1, 2, 3, 4, 5, 6, 7, 8, 0xf8, 0x01, 0xff, 0x01])),
  ])
}

function setup(t, { data, wal = true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-directory-')))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const agy = path.join(home, '.gemini', 'antigravity-cli')
  fs.mkdirSync(path.join(agy, 'conversations'), { recursive: true })
  fs.mkdirSync(path.join(agy, 'presence'))
  const gone = path.join(home, 'work', 'old')
  const cwd = path.join(home, 'work', 'a much longer name & café #2')
  const bundle = path.join(home, 'bundle-not-there-yet')
  fs.mkdirSync(cwd, { recursive: true })
  const file = path.join(agy, 'conversations', `${ID}.db`)
  const before = data || record(gone, bundle)
  const db = new Database(file)
  if (wal) db.pragma('journal_mode = WAL')
  db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER, step_payload BLOB)')
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', before)
  db.prepare('INSERT INTO steps VALUES (0, ?)').run(Buffer.from(url(gone)))
  db.close()
  const stored = () => {
    const read = new Database(file, { readonly: true })
    try { return read.prepare('SELECT data FROM trajectory_metadata_blob').pluck().get() } finally { read.close() }
  }
  const warnings = []
  const follow = options => followAgyConversationDirectory({ conversationId: ID, cwd, home, warn: message => warnings.push(message), ...options })
  return { home, agy, gone, cwd, bundle, file, before, stored, warnings, follow }
}

test('a conversation whose directory was renamed records the directory it wakes in', async t => {
  const { gone, cwd, bundle, before, stored, warnings, follow } = setup(t)
  assert.deepEqual(await follow(), { moved: true, from: gone, to: cwd })
  // Only the directory changes: the bundle, the remote's address (which contains
  // the old path) and every other field keep their bytes.
  const expected = Buffer.concat([
    field(1, Buffer.concat([
      field(1, url(cwd)), field(2, url(cwd)),
      field(3, Buffer.concat([field(1, 'origin-id'), field(2, `https://example.org${gone}`)])), field(4, 'tlda/paper'),
    ])),
    before.subarray(before.indexOf(field(1, Buffer.concat([field(1, url(bundle)), field(3, '')]))), before.indexOf(field(7, url(gone)))),
    field(7, url(cwd)),
    before.subarray(before.indexOf(field(7, url(bundle)))),
  ])
  assert.ok(stored().equals(expected))
  assert.ok(withAgyRecordedDirectory(stored(), gone).equals(before), 'and it converts back to the same bytes')
  assert.deepEqual(warnings, [])
})

test('a workspace without a repository root is followed too', async t => {
  const home = path.join(os.tmpdir(), 'agy-directory-no-such')
  const { cwd, stored, follow } = setup(t, { data: record(`${home}/old`, `${home}/bundle`, { root: null }) })
  assert.equal((await follow()).moved, true)
  assert.equal(agyRecordedDirectory(stored()), cwd)
})

test('a directory reached through a link is recorded by its real path', async t => {
  const { home, cwd, stored, follow } = setup(t)
  const link = path.join(home, 'link')
  fs.symlinkSync(cwd, link)
  assert.equal((await follow({ cwd: link })).to, cwd)
  assert.equal(agyRecordedDirectory(stored()), cwd)
})

test('a conversation that already records the directory it wakes in is left alone, quietly', async t => {
  const { gone, before, stored, warnings, follow } = setup(t)
  fs.mkdirSync(gone)
  assert.equal((await follow({ cwd: gone })).moved, false)
  assert.ok(stored().equals(before))
  assert.deepEqual(warnings, [])
})

test('a recorded directory that links to the one it wakes in is left alone, quietly', async t => {
  const { gone, cwd, before, stored, warnings, follow } = setup(t)
  fs.symlinkSync(cwd, gone)
  assert.equal((await follow()).moved, false)
  assert.ok(stored().equals(before))
  assert.deepEqual(warnings, [])
})

test('a recorded directory that is now a different checkout is left alone and reported', async t => {
  const { gone, cwd, before, stored, warnings, follow } = setup(t)
  fs.mkdirSync(gone)
  fs.writeFileSync(path.join(gone, 'another-checkout'), '')
  const result = await follow()
  assert.equal(result.moved, false)
  assert.ok(stored().equals(before))
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes(gone) && warnings[0].includes(cwd) && warnings[0].includes('its shell commands run there'), warnings[0])
})

const refused = [
  ['is not a protobuf message', () => Buffer.from([7, 255, 1, 2]), /not a protobuf message/],
  ['ends partway through a field', () => record('/no-such/old', '/no-such/bundle').subarray(0, -3), /not a protobuf message/],
  ['names no directory', () => field(3, 'trajectory'), /names no directory/],
  ['has a different repository root', () => record('/no-such/old/paper', '/no-such/bundle', { root: '/no-such/old' }), /repository root is another directory/],
  ['lists a different directory', () => record('/no-such/old', '/no-such/bundle', { listed: '/no-such/other' }), /two lists of directories disagree/],
]
for (const [what, data, reason] of refused) {
  test(`a record that ${what} is left alone, and the reason is given`, async t => {
    const { before, stored, warnings, follow } = setup(t, { data: data() })
    assert.equal((await follow()).moved, false)
    assert.ok(stored().equals(before))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], reason)
  })
}

test('a missing conversation file does not stop the wake', async t => {
  const { warnings, follow } = setup(t)
  assert.equal((await follow({ conversationId: 'another-conversation' })).moved, false)
  assert.match(warnings[0], /there is no .*another-conversation\.db/)
})

test('a conversation open in another process is left alone', async t => {
  const { agy, before, stored, warnings, follow } = setup(t)
  const lock = path.join(agy, 'presence', `${ID}.lock`)
  fs.writeFileSync(lock, '')
  const holder = spawnChild(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(lock)}, 'r+'); console.log('open'); setInterval(() => {}, 1000)`], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => holder.kill())
  await new Promise(resolve => holder.stdout.once('data', resolve))
  assert.equal((await follow()).moved, false)
  assert.ok(stored().equals(before))
  assert.match(warnings[0], new RegExp(`open in process ${holder.pid}`))
  holder.kill()
  await new Promise(resolve => holder.once('exit', resolve))
  assert.equal((await follow()).moved, true, 'and is followed once that process has gone')
})

test('a conversation another writer has locked is left alone', async t => {
  const { file, before, stored, warnings, follow } = setup(t)
  const writer = new Database(file)
  writer.exec('BEGIN IMMEDIATE')
  assert.equal((await follow({ processesHolding: async () => [] })).moved, false)
  writer.exec('ROLLBACK')
  writer.close()
  assert.ok(stored().equals(before))
  assert.match(warnings[0], /locked/)
})

test('waking an agy agent after its directory was renamed updates its conversation before agy starts', async t => {
  const { home, cwd, stored } = setup(t)
  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin)
  fs.symlinkSync(process.execPath, path.join(bin, 'agy'))
  fs.mkdirSync(path.join(home, '.gemini', 'config'))
  fs.writeFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { tlda: managedMcpCommand() } }))
  const saved = { ...process.env }
  Object.assign(process.env, { HOME: home, TMPDIR: home, PATH: `${bin}${path.delimiter}${saved.PATH}` })
  t.after(() => { delete process.env.TMPDIR; Object.assign(process.env, saved) })
  let atStart = null
  await assert.rejects(launchMintProcess({
    name: 'reader', mintId: 'mint-reader', fleetId: 'fleet:reader', kind: 'agy', model: 'agy', cwd, resumeId: ID,
    config: { modelSpecs: { agy: { alias: 'agy', id: 'gemini-3-pro', harness: 'agy' } } },
    permissionGrant: 'test', permissionSet: { type: 'permission-set', name: 'test', operations: { read: { allow: ['/tmp'], deny: [] }, write: { allow: ['/tmp'], deny: [] }, spawn: { allow: [], deny: [] } }, rules: [] },
    recordPreSpawnSession: async () => {},
    _deps: {
      resolveApi: () => ({ base: 'https://example.invalid' }),
      uniqueSessionName: async name => name,
      resolveDnsAlias: async () => null,
      spawnTmux: async () => { atStart = agyRecordedDirectory(stored()); throw new Error('stopped before agy starts') },
    },
  }), /stopped before agy starts/)
  assert.equal(atStart, cwd)
})
