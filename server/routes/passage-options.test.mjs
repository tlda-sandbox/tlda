import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import routes from './projects.mjs'
import { closeProjectStore, initProjectStore, sourceLifecycleStore, outputDir } from '../lib/project-store.mjs'
import { onGlobalEvent } from '../lib/sync-rooms.mjs'

for (const role of ['AUTHOR', 'COMMITTER']) {
  process.env['GIT_' + role + '_NAME'] = 'garden'
  process.env['GIT_' + role + '_EMAIL'] = 'garden@example.invalid'
}

test('accepted Git source, history, rankings, critique, selection and undo', async t => {
  const name = 'garden-notes', file = 'beds.tex'
  const dir = await mkdtemp(join(tmpdir(), 'passage-options-'))
  await initProjectStore(dir)
  const app = express(), events = [], sent = []
  const unsubscribe = onGlobalEvent(event => { if (event.type === 'passage-options-changed') events.push(event) })
  app.use(express.json())
  app.use('/api/projects', routes)
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => {
    unsubscribe()
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    await rm(dir, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + server.address().port + '/api/projects'
  async function call(path, data, status = 200) {
    const r = await fetch(base + (path ? '/' + name + path : ''), data && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    })
    const body = await r.json()
    assert.equal(r.status, status, JSON.stringify(body))
    return body
  }
  await call('', { name, documentRoots: [file] }, 201)
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const commit = async content => {
    const parent = await git.head(name)
    const revision = await git.acceptRevision({ project: name, parent, files: [{ path: file, content }] })
    await git.advanceHead(name, revision, parent)
    return revision
  }
  const original = 'See \\citep{fern}.\nWe water\nthe beans. See \\eqref{rain}.'
  const old = await commit(original.replace('We water\nthe beans.', 'We plant seeds.'))
  const head = await commit(original)
  const accepted = async () => (await git.readRevisionFiles(await git.head(name), [file])).get(file).toString()
  const output = outputDir(name)
  await mkdir(output, { recursive: true })
  await writeFile(join(output, 'beds.bbl'), '\\bibitem[{Fern(2010)}]{fern}')
  await writeFile(join(output, 'beds-theorem-map.json'), JSON.stringify({ rain: { number: '{3}' } }))
  await writeFile(join(output, 'beds-macros.json'), JSON.stringify({ macros: { '\\rain': 'R' } }))
  let reject = false
  app.locals.sourceRoomDaemon = {
    async submitFiles(project, { files, expectedRevision }) {
      assert.equal(project, name)
      assert.equal(expectedRevision, await git.head(name))
      if (reject) return { status: 409, body: { ok: false } }
      return { status: 202, body: { ok: true, revision: await commit(files[0].content) } }
    },
  }
  app.locals.sendPassageCritique = async payload => { sent.push(payload); return { event_ids: [7] } }
  const root = '/passage-options'
  const body = { file, author: 'fleet:ada', author_name: 'ada', edited: false, why: 'Clarity.',
    before: 'We water the beans.', after: 'We mist the beans.' }
  await call(root, { ...body, base_revision: old }, 409)
  const { slot_id, option_id } = await call(root, { ...body, base_revision: head })
  assert.equal(events.length, 1)
  assert.equal(events[0].slot_id, slot_id)
  assert.equal(events[0].name, name)
  assert.equal(events[0].action, 'register')
  const version = 'ver:' + old.slice(0, 7)
  const list = await call(root + '?versions=' + old.slice(0, 7))
  assert.equal(list.revision, head)
  assert.deepEqual(list.macros, { '\\rain': 'R' })
  const [slot] = list.slots
  assert.equal(slot.anchor_source, 'We water\nthe beans.')
  assert.equal(slot.line, 2)
  assert.equal(slot.context_before_readable, 'See (Fern, 2010).')
  assert.equal(slot.context_after_readable, 'See (3).')
  assert.equal(slot.readable, slot.options[0].readable)
  assert.equal(slot.target, 'beds')
  assert.deepEqual(slot.options.map(o => o.option_id), slot.ordered_option_ids)
  assert.equal(slot.options.find(o => o.option_id === version).source, 'We plant seeds.')
  assert.deepEqual((await call(root + '?file=pots.tex')).slots, [])
  app.locals.sendProjectSourceDaemon = async () => ({ tags: [{ name: 'spring', commit: old, at: 1, changes: {} }] })
  assert.equal((await call(root)).slots[0].options.find(o => o.option_id === version).label, 'spring · ' + old.slice(0, 7))
  const route = root + '/' + slot_id
  const vote = { voter_id: 'fleet:ben', voter_name: 'ben', ranking: [option_id, 'live'] }
  for (const ranking of [['other'], ['ver:0000000'], ['live', 'live'], []]) await call(route + '/rank', { ...vote, ranking }, 400)
  await call(route + '/rank', { ...vote, note: 'a'.repeat(121) }, 400)
  await call(route + '/rank', { ...vote, ranking: [version] })
  const ranked = await call(route + '/rank', vote)
  assert.equal(ranked.rankings.length, 1)
  assert.equal(ranked.top_attribution, '#1 by ben')
  assert.equal(ranked.ordered_option_ids[0], option_id)
  const voted = (await call(root + '?versions=')).slots[0]
  assert.equal(voted.options[0].option_id, option_id)
  assert.deepEqual(voted.options[0].rankings, [{ voter_id: 'fleet:ben', voter_name: 'ben', rank: 1, note: '' }])
  assert.equal(voted.options[1].rankings[0].rank, 2)
  await call(route + '/critique', { from: 'fleet:reader', message: 'Keep the timing.' })
  assert.deepEqual(sent[0].metadata, { project: name, file, line: 2, slot_id })
  assert.equal(sent[0].to, 'fleet:ada')
  assert.match(sent[0].message, /^None of these .*Keep the timing\./)
  const use = { file, slot_id, option_id, passage: slot.anchor_source, next: body.after }
  await call('/passage', { ...use, next: 'Other.' }, 409)
  reject = true
  await call('/passage', use, 409)
  assert.equal(events.length, 3)
  assert.equal(await accepted(), original)
  reject = false
  await call('/passage', use, 202)
  assert.equal(await accepted(), original.replace(slot.anchor_source, body.after))
  await call('/passage', use, 409)
  const [applied] = (await call(root + '?versions=')).slots
  const back = applied.options.find(o => o.kind === 'previous')
  assert.equal(back.source, slot.anchor_source)
  await call('/passage', { file, slot_id, option_id: back.option_id, passage: applied.anchor_source, next: back.source }, 202)
  assert.equal(await accepted(), original)
  await call('/passage', { ...use, option_id: version, next: 'We plant seeds.' }, 202)
  assert.equal(await accepted(), original.replace(slot.anchor_source, 'We plant seeds.'))
  await commit('Changed elsewhere.')
  assert.equal((await call(root + '?versions=')).slots[0].stale, true)
})
