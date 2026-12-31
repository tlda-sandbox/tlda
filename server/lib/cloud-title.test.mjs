import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { cloudSessionFleetId } from '../../shared/cloud-session-identity.mjs'
import { createCloudJoin } from './cloud-join.mjs'
import { createCloudTitle } from './cloud-title.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-cloud-title-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')
const MACHINE = 'claude-cloud-a', SESSION = 'session_ABCDEFGH2wuvb63n', id = cloudSessionFleetId(SESSION)

async function fixture(t, { name, launched = false, joined = true } = {}) {
  const machines = { [MACHINE]: { provider: 'claude', accountContext: '/accounts/a' } }
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const cloudJoin = createCloudJoin({ machines, fleetStore: store })
  if (joined) {
    await cloudJoin.claim(id, SESSION, MACHINE)
    await store.renameAgentFriendlyName(id, name || 'claude-2wuvb63n')
    if (launched) await store.updateAgentMeta(id, { launched_by: 'fleet:boss', cloud_title: {} })
  }
  const cloudTitle = createCloudTitle({ cloudJoin, fleetStore: store })
  return { store, report: title => cloudTitle(SESSION, MACHINE, title), nameNow: async () => (await store.getAgent(id)).friendly_name, rename: next => store.renameAgentFriendlyName(id, next) }
}

test('a session nobody named is a placeholder, before and after it joins, and gets no title', async t => {
  assert.deepEqual(await (await fixture(t, { joined: false })).report(null), { agent_id: id, name: null, placeholder: true, launched: false })
  const { report, rename } = await fixture(t)
  const first = await report(null)
  assert.equal(first.placeholder, true)
  assert.equal(first.set_title, undefined)
  await rename('homework-links')
  assert.equal((await report(null)).set_title, 'homework-links')
})

test('a launched agent replaces the title its routine gave, and a later tlda rename moves it', async t => {
  const { report, rename } = await fixture(t, { name: 'phone-zoom', launched: true })
  const first = await report('tlda cloud worker launch')
  assert.equal(first.launched, true)
  assert.equal(first.set_title, 'phone-zoom')
  assert.equal((await report('phone-zoom')).set_title, undefined)
  await rename('phone-pan')
  assert.equal((await report('phone-zoom')).set_title, 'phone-pan')
  assert.equal((await report('phone-pan')).set_title, undefined)
})

test('a title that did not take is sent again, and is never read as a rename back', async t => {
  const { report, rename, nameNow } = await fixture(t, { name: 'one', launched: true })
  await report(null); await report('one')
  await rename('two')
  assert.equal((await report('one')).set_title, 'two')
  assert.equal((await report('one')).set_title, 'two')
  assert.equal(await nameNow(), 'two')
})

test('a rename on claude.ai becomes the tlda name, and its wording there stays', async t => {
  const { store, report, nameNow } = await fixture(t, { name: 'one', launched: true })
  await report(null); await report('one')
  const followed = await report('Homework links')
  assert.equal(followed.renamed, true)
  assert.equal(followed.set_title, undefined)
  assert.equal(await nameNow(), 'homework-links')
  assert.equal((await report('Homework links')).set_title, undefined)
  await store.renameAgentFriendlyName(id, 'homework-pages')
  assert.equal((await report('Homework links')).set_title, undefined, 'a title a person chose is never replaced')
  await report('one')
  store.upsertAgent({ id: 'fleet:other', friendly_name: 'taken', registered_at: new Date().toISOString() })
  await report('Taken')
  assert.notEqual(await nameNow(), 'taken')
  assert.match(await nameNow(), /^taken/)
})

test('renamed in both places, or titled before tlda ever saw it: neither is undone', async t => {
  const both = await fixture(t, { name: 'one', launched: true })
  await both.report(null); await both.report('one')
  await both.rename('two')
  assert.equal((await both.report('Three')).set_title, undefined)
  assert.equal(await both.nameNow(), 'two')
  const old = await fixture(t, { name: 'veteran' })
  assert.equal((await old.report('Some title')).set_title, undefined)
  assert.equal(await old.nameNow(), 'veteran')
  await old.rename('veteran-2')
  assert.equal((await old.report('Some title')).set_title, undefined, 'tlda did not set that title')
})

test('a title set before the session was named becomes its name', async t => {
  const { report, nameNow } = await fixture(t)
  assert.equal((await report('Grade export')).renamed, true)
  assert.equal(await nameNow(), 'grade-export')
})
