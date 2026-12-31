import { leaveOption, presentSlot, registerOption, summarizeSlot } from '../lib/passage-options-store.mjs'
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
  const backup = await commit(original.replace('We water\nthe beans.', 'We soak the beans.'))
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
  app.locals.sendProjectSourceDaemon = async () => ({
    tags: [
      { name: 'pre-cleanup-backup', named: false, commit: backup, at: 1, changes: {} },
      { name: 'spring', named: true, commit: old, at: 2, changes: {} },
    ],
  })
  const byTag = (await call(root)).slots[0].options
  assert.equal(byTag.find(o => o.option_id === version).label, 'spring · ' + old.slice(0, 7))
  assert.equal(byTag.find(o => o.option_id === 'ver:' + backup.slice(0, 7)), undefined, 'lightweight backup tags stay out of default Edits')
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
  assert.match(sent[0].message, /^(?:None of these|What’s wrong with this edit) .*Keep the timing\./)
  const use = { file, slot_id, option_id, passage: slot.anchor_source, next: body.after }
  await call('/passage', { ...use, next: 'Other.' }, 409)
  reject = true
  await call('/passage', use, 409)
  assert.equal(events.length, 3)
  assert.equal(await accepted(), original)
  reject = false
  await call('/passage', use, 202)
  assert.equal(await accepted(), original.replace(slot.anchor_source, body.after))
  // Applying an agent-proposed option notifies its author via sendPassageCritique.
  assert.equal(sent.length, 2)
  assert.equal(sent[1].from, 'fleet:tlda')
  assert.equal(sent[1].to, 'fleet:ada')
  assert.deepEqual(sent[1].metadata, {
    type: 'passage_applied',
    project: name,
    file,
    line: 2,
    slot_id,
    option_id,
  })
  assert.equal(sent[1].message, `Applied your proposed edit in ${file}, line 2 (${slot_id}).`)
  await call('/passage', use, 409)
  const [applied] = (await call(root + '?versions=')).slots
  const back = applied.options.find(o => o.kind === 'previous')
  assert.equal(back.source, slot.anchor_source)
  // Applying a displaced previous option (no author) sends no notification.
  await call('/passage', { file, slot_id, option_id: back.option_id, passage: applied.anchor_source, next: back.source }, 202)
  assert.equal(await accepted(), original)
  assert.equal(sent.length, 2)
  // Notification failure must not break the 202 response for a committed edit.
  app.locals.sendPassageCritique = async () => { throw new Error('fleet bus temporarily offline') }
  const notifiedFail = await call('/passage', use, 202)
  assert.equal(notifiedFail.written, true)
  assert.equal(await accepted(), original.replace(slot.anchor_source, body.after))
  // Restore original before testing historical version apply.
  const [reapplied] = (await call(root + '?versions=')).slots
  const backAgain = reapplied.options.find(o => o.kind === 'previous')
  await call('/passage', { file, slot_id, option_id: backAgain.option_id, passage: reapplied.anchor_source, next: backAgain.source }, 202)
  assert.equal(await accepted(), original)
  await call('/passage', { ...use, option_id: version, next: 'We plant seeds.' }, 202)
  assert.equal(await accepted(), original.replace(slot.anchor_source, 'We plant seeds.'))
  await commit('Changed elsewhere.')
  assert.equal((await call(root + '?versions=')).slots[0].stale, true)
})

test('ranked earlier wording stays visible and retains #1 attribution across B2, apply, and undo; unranked earlier drafts remain recoverable', async t => {
  const name = 'earlier-wording', file = 'beds.tex'
  const dir = await mkdtemp(join(tmpdir(), 'passage-options-earlier-'))
  await initProjectStore(dir)
  const app = express()
  app.use(express.json())
  app.use('/api/projects', routes)
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => {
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
  const original = 'Lead. We water the beans at dawn. Tail.\n'
  await commit(original)
  const accepted = async () => (await git.readRevisionFiles(await git.head(name), [file])).get(file).toString()
  app.locals.sourceRoomDaemon = {
    async submitFiles(project, { files, expectedRevision }) {
      assert.equal(project, name)
      assert.equal(expectedRevision, await git.head(name))
      return { status: 202, body: { ok: true, revision: await commit(files[0].content) } }
    },
  }
  const root = '/passage-options'
  const P0 = 'We water the beans at dawn.'
  const A1 = 'We soak the beans at sunrise.'
  const B0 = 'We sprinkle the beans before breakfast.'
  const B1 = 'We mist the beans when morning dew settles.'
  const B2 = 'Fixed-hour irrigation is replaced by morning probe checks.'
  const rA1 = await call(root, { file, before: P0, after: A1, edited: false, why: 'Direct.', author: 'fleet:ada', author_name: 'ada' })
  const rB0 = await call(root, { file, before: P0, after: B0, edited: false, why: 'Draft zero.', author: 'fleet:ben', author_name: 'ben' })
  const rB1 = await call(root, { file, before: P0, after: B1, edited: false, why: 'Highlights dew.', author: 'fleet:ben', author_name: 'ben' })
  const slotId = rA1.slot_id
  await call(root + '/' + slotId + '/rank', { voter_id: 'fleet:cal', voter_name: 'cal', ranking: [rB1.option_id] })
  const rB2 = await call(root, { file, before: P0, after: B2, edited: false, why: 'Different framing.', author: 'fleet:ben', author_name: 'ben' })

  const afterB2 = (await call(root + '?versions=&includeSuperseded=1')).slots[0]
  assert.equal(afterB2.top_attribution, '#1 by cal')
  assert.equal(afterB2.options[0].option_id, rB1.option_id)
  assert.deepEqual(afterB2.options[0].rankings, [{ voter_id: 'fleet:cal', voter_name: 'cal', rank: 1, note: '' }])
  assert.equal(afterB2.options.find(o => o.option_id === rB1.option_id).superseded_by, null)
  assert.deepEqual(afterB2.options.find(o => o.option_id === rB2.option_id).rankings, [])
  assert.equal(afterB2.options.find(o => o.option_id === rB0.option_id).superseded_by, rB1.option_id)

  // Apply B1 -> exact bytes, live keeps #1 by cal; undo restores original with B1 still #1 by cal.
  await call('/passage', { file, slot_id: slotId, option_id: rB1.option_id, passage: P0, next: B1 }, 202)
  assert.equal(await accepted(), original.replace(P0, B1))
  const appliedB1 = (await call(root + '?versions=&includeSuperseded=1')).slots[0]
  assert.equal(appliedB1.top_attribution, '#1 by cal')
  assert.equal(appliedB1.options[0].option_id, 'live')
  assert.deepEqual(appliedB1.options[0].rankings, [{ voter_id: 'fleet:cal', voter_name: 'cal', rank: 1, note: '' }])
  assert.deepEqual(appliedB1.options.find(o => o.option_id === rB2.option_id).rankings, [])
  const prev = appliedB1.options.find(o => o.kind === 'previous')
  await call('/passage', { file, slot_id: slotId, option_id: prev.option_id, passage: B1, next: P0 }, 202)
  assert.equal(await accepted(), original)
  const undone = (await call(root + '?versions=&includeSuperseded=1')).slots[0]
  assert.equal(undone.top_attribution, '#1 by cal')
  assert.equal(undone.options[0].option_id, rB1.option_id)

  // Unranked superseded B0 stays recoverable via Use this and undoes byte-for-byte.
  await call('/passage', { file, slot_id: slotId, option_id: rB0.option_id, passage: P0, next: B0 }, 202)
  assert.equal(await accepted(), original.replace(P0, B0))
  const appliedB0 = (await call(root + '?versions=&includeSuperseded=1')).slots[0]
  const prevAfterB0 = appliedB0.options.find(o => o.kind === 'previous' && o.source === P0)
  await call('/passage', { file, slot_id: slotId, option_id: prevAfterB0.option_id, passage: B0, next: P0 }, 202)
  assert.equal(await accepted(), original)

  // A writer can submit several competing options in the same slot.
  const proposal = { file, before: P0, edited: false, author: 'fleet:dee', author_name: 'dee', why: 'Specify when.' }
  const first = await call(root, { ...proposal, after: 'We irrigate at noon.' })
  const second = await call(root, { ...proposal, slot_id: first.slot_id, after: 'We irrigate at dusk.' })
  assert.equal(first.slot_id, second.slot_id)
  const active = (await call(root + '?versions=')).slots[0].options.filter(o => o.author === proposal.author)
  assert.deepEqual(new Set(active.map(o => o.option_id)), new Set([first.option_id, second.option_id]))
  await call(root, { ...proposal, slot_id: 'unknown', after: 'We irrigate.' }, 404)

  // Direct compare apply uses the same guarded transaction and undo as Edits.
  const apply = { file, passage: P0, next: 'We water at midday.', why: 'Clarify the hour.', editedBy: 'dee' }
  await call('/passage', { ...apply, base_revision: '0'.repeat(40) }, 409)
  assert.equal(await accepted(), original)
  const applied = await call('/passage', { ...apply, base_revision: await git.head(name) }, 202)
  assert.equal(applied.written, true)
  assert.equal(applied.slot_id, first.slot_id)
  const changed = (await call(root + '?versions=')).slots[0]
  assert.equal(changed.options.find(o => o.is_live).why, apply.why)
  const previous = changed.options.find(o => o.kind === 'previous' && o.source === P0)
  await call('/passage', { file, slot_id: first.slot_id, option_id: previous.option_id, passage: apply.next, next: P0 }, 202)
  assert.equal(await accepted(), original)
})

test('GET /passage-options?summary=1 tracks pending, applied, reverted, superseded, and stale without reading Git history tags', async t => {
  const name = 'summary-book', file = 'chapter.qmd'
  const dir = await mkdtemp(join(tmpdir(), 'passage-summary-'))
  await initProjectStore(dir)
  const app = express()
  app.use(express.json())
  app.use('/api/projects', routes)
  let daemonTagReads = 0
  app.locals.sendProjectSourceDaemon = async () => {
    daemonTagReads++
    return { tags: [] }
  }
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => {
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
  // Empty project before first source commit still answers 200 with 0 pending.
  const empty = await call('/passage-options?summary=1')
  assert.equal(empty.pending_slots, 0)
  assert.equal(empty.pending_options, 0)
  assert.deepEqual(empty.slots, [])
  assert.equal(daemonTagReads, 0)

  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const commit = async content => {
    const parent = await git.head(name)
    const revision = await git.acceptRevision({ project: name, parent, files: [{ path: file, content }] })
    await git.advanceHead(name, revision, parent)
    return revision
  }
  const P1 = 'First paragraph in the Quarto chapter.'
  const P2 = 'Second paragraph discussing calibration.'
  const original = `# Chapter\n\n${P1}\n\n${P2}\n`
  await commit(original)
  app.locals.sourceRoomDaemon = {
    async submitFiles(_project, { files }) {
      return { status: 202, body: { ok: true, revision: await commit(files[0].content) } }
    },
  }

  // Two writers propose alternatives on P1; one writer proposes on P2.
  const a1 = await call('/passage-options', {
    file, before: P1, after: 'First clearer paragraph in the Quarto chapter.', edited: false,
    why: 'Tighter.', author: 'fleet:ada', author_name: 'ada',
  })
  const b1 = await call('/passage-options', {
    file, before: P1, after: 'Opening paragraph in the Quarto chapter.', edited: false,
    why: 'More direct.', author: 'fleet:ben', author_name: 'ben',
  })
  const c1 = await call('/passage-options', {
    file, before: P2, after: 'Second paragraph explaining calibration.', edited: false,
    why: 'Clearer verb.', author: 'fleet:cal', author_name: 'cal',
  })
  assert.equal(a1.slot_id, b1.slot_id)

  // Ada revises her own draft -> a1 is superseded by a2.
  const a2 = await call('/passage-options', {
    file, before: P1, after: 'First concise paragraph in the Quarto chapter.', edited: false,
    why: 'Tighter v2.', author: 'fleet:ada', author_name: 'ada',
  })
  const s1 = await call('/passage-options?summary=1')
  assert.equal(daemonTagReads, 0, 'summary never invokes daemon checkout-tags')
  assert.equal(s1.pending_slots, 2)
  assert.equal(s1.pending_options, 3)
  const slot1 = s1.slots.find(s => s.slot_id === a1.slot_id)
  assert.ok(slot1.superseded_option_ids.includes(a1.option_id))
  assert.ok(slot1.active_option_ids.includes(a2.option_id))
  assert.ok(slot1.active_option_ids.includes(b1.option_id))

  // Reader accepts a2 on slot 1 -> slot 1 settles (even with Ben's unchosen option still present),
  // response includes option_id, and pending_slots drops from 2 to 1.
  const applied = await call('/passage', {
    file, slot_id: a1.slot_id, option_id: a2.option_id,
    passage: P1, next: 'First concise paragraph in the Quarto chapter.',
  }, 202)
  assert.equal(applied.option_id, a2.option_id)
  const s2 = await call('/passage-options?summary=1')
  assert.equal(s2.pending_slots, 1)
  const slot1Applied = s2.slots.find(s => s.slot_id === a1.slot_id)
  assert.equal(slot1Applied.pending_count, 0)
  assert.equal(slot1Applied.live_is_applied, true)
  assert.equal(slot1Applied.last_action, 'applied')
  assert.ok(slot1Applied.live_option_ids.includes(a2.option_id))

  // Reverting slot 1 sets last_action='reverted' and live_is_applied=false without re-nagging old options.
  const full1 = (await call('/passage-options?versions=')).slots.find(s => s.slot_id === a1.slot_id)
  const prevOpt = full1.options.find(o => o.kind === 'previous')
  await call('/passage', {
    file, slot_id: a1.slot_id, option_id: prevOpt.option_id,
    passage: full1.anchor_source, next: prevOpt.source,
  }, 202)
  const s3 = await call('/passage-options?summary=1')
  const slot1Reverted = s3.slots.find(s => s.slot_id === a1.slot_id)
  assert.equal(slot1Reverted.live_is_applied, false)
  assert.equal(slot1Reverted.last_action, 'reverted')
  assert.equal(slot1Reverted.pending_count, 0)
  assert.equal(s3.pending_slots, 1)

  // A brand-new proposal arriving after the decision immediately makes slot 1 pending again.
  const d1 = await call('/passage-options', {
    file, before: P1, after: 'Fresh intro paragraph for the Quarto chapter.', edited: false,
    why: 'New take.', author: 'fleet:dee', author_name: 'dee',
  })
  const s4 = await call('/passage-options?summary=1')
  assert.equal(s4.pending_slots, 2)
  assert.equal(s4.slots.find(s => s.slot_id === a1.slot_id).pending_count, 1)
  assert.ok(s4.slots.find(s => s.slot_id === a1.slot_id).active_option_ids.includes(d1.option_id))

  // External rewrite invalidating P2 marks slot 2 stale and removes it from pending_slots.
  await commit(`# Chapter\n\n${P1}\n\nCompletely rewritten second section.\n`)
  const s5 = await call('/passage-options?summary=1')
  assert.equal(s5.pending_slots, 1)
  const slot2Stale = s5.slots.find(s => s.slot_id === c1.slot_id)
  assert.equal(slot2Stale.stale, true)
  assert.equal(slot2Stale.pending_count, 0)
  assert.equal(daemonTagReads, 0)
})

test('an edit that is left is not waiting any more, keeps its words, and can be brought back', () => {
  const text = 'The north bed gets the morning sun. The south bed is dry.\n'
  const slots = [], add = (author, after) => registerOption(slots, text, 'a'.repeat(40), { file: 'main.md', before: 'The south bed is dry.', after, edited: false, why: 'x', author: `fleet:${author}`, author_name: author, slot_id: slots[0]?.slot_id })
  const first = add('gardener', 'The south bed dries out.').option, second = add('beekeeper', 'The south bed is parched.').option
  const seen = () => presentSlot(slots[0], { text, revision: 'a'.repeat(40) })
  assert.equal(seen().pending_count, 2)
  leaveOption(slots[0], first.option_id, true); leaveOption(slots[0], first.option_id, true)
  assert.deepEqual([seen().pending_count, seen().left_option_ids], [1, [first.option_id]])
  assert.ok(seen().options.some(option => option.option_id === first.option_id && option.source === 'The south bed dries out.'))
  leaveOption(slots[0], second.option_id, true)
  assert.equal(summarizeSlot(slots[0], { text }).pending_count, 0)
  leaveOption(slots[0], first.option_id, false)
  assert.deepEqual([seen().pending_count, seen().left_option_ids], [1, [second.option_id]])
  assert.throws(() => leaveOption(slots[0], 'live', true), { status: 404 })
})
