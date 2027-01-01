import test from 'node:test'
import assert from 'node:assert/strict'
import { presentSlot, recordRanking, registerOption, withdrawOption } from './passage-options-store.mjs'

const text = 'Morning. We water\nthe beans before noon. Evening.'
const file = 'beds.tex'
const write = (slots, before, after, name = 'ada', edited = false, live = text) =>
  registerOption(slots, live, 'r1', { file, before, after, author: 'fleet:' + name, author_name: name, why: 'Clearer.', edited })

test('a bridging proposal unifies both slots without normalizing unrelated bytes', () => {
  const slots = []
  const first = write(slots, 'We water', 'Mist')
  const last = write(slots, 'before noon.', 'early.', 'ben')
  assert.equal(slots.length, 2)
  const { slot } = write(slots, 'water the beans before', 'start at', 'cam')
  assert.equal(slots.length, 1)
  assert.equal(slot.slot_id, first.slot.slot_id)
  assert.equal(slot.current_source, 'We water\nthe beans before noon.')
  assert.deepEqual(slot.options.map(o => o.source), ['Mist\nthe beans before noon.', 'We water\nthe beans early.', 'We start at noon.'])
  assert.equal(slot.options[1].option_id, last.option.option_id)
  const shown = presentSlot(slot, { text })
  assert.equal(shown.context_before, 'Morning.')
  assert.equal(shown.context_after, 'Evening.')
  assert.deepEqual([shown.line, shown.start_word, shown.end_word], [1, 1, 7])
  assert.equal(shown.top_attribution, '')
  assert.equal(shown.ordered_option_ids[0], 'live')
  assert.equal(presentSlot(slot, { text: 'Something else.' }).stale, true)
})

test('only unstarred, unranked older proposals by the same writer fold', () => {
  const slots = []
  const put = (source, author) => write(slots, 'the beans', source, author)
  const saved = put('peas').option
  saved.starred = true
  const voted = put('leeks').option
  recordRanking(slots[0], { voter_id: 'fleet:cal', voter_name: 'cal', ranking: [voted.option_id] }, new Set([voted.option_id]))
  const old = put('roots').option
  const other = put('soil', 'ben').option
  const { slot, option } = put('seeds')
  assert.equal(old.superseded_by, option.option_id)
  assert.equal(saved.superseded_by, null)
  assert.equal(voted.superseded_by, null)
  assert.equal(other.superseded_by, null)
  const activeView = presentSlot(slot, { text })
  assert.equal(activeView.options.length, 5)
  assert.equal(activeView.options[0].option_id, voted.option_id)
  assert.equal(activeView.top_attribution, '#1 by cal')
  assert.deepEqual(activeView.options.find(o => o.option_id === option.option_id).rankings, [])
  const fullView = presentSlot(slot, { text, includeSuperseded: true })
  assert.equal(fullView.options.length, 6)
  assert.equal(fullView.options.at(-1).option_id, old.option_id)
})

test('taking back a proposal preserves the paper, decisions and protected drafts', () => {
  const slots = []
  const { slot, option } = write(slots, 'the beans', 'peas')
  const withdraw = (o, by = 'fleet:ada', current = text) => withdrawOption(slot, o, by, current)
  assert.throws(() => withdraw(option, 'fleet:ben'), /another writer/)
  option.starred = true
  assert.throws(() => withdraw(option), /starred/)
  option.starred = false
  recordRanking(slot, { voter_id: 'reader', voter_name: 'reader', ranking: [option.option_id] }, new Set([option.option_id]))
  assert.throws(() => withdraw(option), /ranked/)
  const live = write(slots, 'the beans', 'the beans', 'ben').option
  assert.throws(() => withdraw(live, 'fleet:ben'), /in the paper/)
  const other = write(slots, 'the beans', 'roots', 'cam').option
  const changed = text.replace('the beans', 'the peas')
  const applied = write(slots, 'the beans', 'the peas', 'ada', true, changed).option
  const saved = structuredClone(slot)
  for (const o of [applied, slot.options.find(o => o.kind === 'previous')]) {
    assert.throws(() => withdraw(o, 'fleet:ada', changed), /version/)
  }
  assert.throws(() => withdraw(other, 'fleet:cam', changed), /already decided/)
  assert.deepEqual(slot, saved)
  const draft = write(slots, 'the peas', 'more peas', 'ben', false, changed).option
  assert.throws(() => withdraw(draft, 'fleet:ben', text), /changed/)
  withdraw(draft, 'fleet:ben', changed)
  assert.throws(() => withdraw(draft, 'fleet:ben', changed), /already been/)
  const view = presentSlot(slot, { text: changed })
  assert.equal(view.pending_count, 0)
  assert.ok(!view.options.some(o => o.option_id === draft.option_id))
  assert.equal(view.anchor_source, 'the peas')
  assert.ok(presentSlot(slot, { text: changed, includeSuperseded: true }).options.some(o => o.option_id === draft.option_id))
})

test('hidden superseded-only votes do not produce a dangling top_attribution', () => {
  const slots = []
  const b1 = write(slots, 'the beans', 'peas', 'ben').option
  const b2 = write(slots, 'the beans', 'roots', 'ben').option
  assert.equal(b1.superseded_by, b2.option_id)
  recordRanking(slots[0], { voter_id: 'fleet:cal', voter_name: 'cal', ranking: [b1.option_id] }, new Set([b1.option_id]))
  const hidden = presentSlot(slots[0], { text })
  assert.equal(hidden.top_attribution, '')
  assert.deepEqual(hidden.options.find(o => o.option_id === b2.option_id).rankings, [])
  const withEarlier = presentSlot(slots[0], { text, includeSuperseded: true })
  assert.equal(withEarlier.top_attribution, '')
  assert.equal(withEarlier.options[0].option_id, 'live')
  assert.equal(withEarlier.options.at(-1).option_id, b1.option_id)
})

test('an edit already in the file keeps the previous version and its vote', () => {
  const slots = []
  const { slot, option } = write(slots, 'the beans', 'the soil')
  const vote = { voter_id: 'fleet:ben', voter_name: 'ben', ranking: ['live'] }
  recordRanking(slot, vote, new Set(['live']))
  const changed = text.replace('the beans', 'the peas')
  write(slots, 'the beans', 'the peas', 'cam', true, changed)
  assert.equal(slots.length, 1)
  const shown = presentSlot(slot, { text: changed })
  assert.equal(shown.anchor_source, 'the peas')
  assert.equal(shown.options.find(o => o.kind === 'previous').source, 'the beans')
  assert.equal(shown.options.find(o => o.option_id === shown.ordered_option_ids[0]).source, 'the beans')
  assert.equal(shown.top_attribution, '#1 by ben')
  recordRanking(slot, { ...vote, ranking: [option.option_id] }, new Set([option.option_id]))
  assert.equal(presentSlot(slot, { text: changed }).rankings.length, 1)
  assert.equal(presentSlot(slot, { text: changed }).ordered_option_ids[0], option.option_id)
})

test('a historical rewrite widens every option and both splice boundaries together', () => {
  const { slot } = write([], 'the beans', 'the roots')
  const old = text.replace('water\nthe beans before', 'mist them at')
  const version = { text: old, hash: '1234567', name: 'spring', date: '2025-01-01' }
  const view = presentSlot(slot, { text, versions: [version, { ...version, hash: '2222222', name: 'winter' }] })
  assert.deepEqual(view.options.map(o => o.source), ['water\nthe beans before', 'water\nthe roots before', 'mist them at'])
  assert.equal(view.options[2].option_id, 'ver:1234567')
  assert.equal(slot.current_source, 'the beans')
})

test('a choice stays available for undo after a writer submits more options', () => {
  const slots = []
  const { slot } = write(slots, 'the beans', 'peas')
  const used = text.replace('the beans', 'peas')
  const applied = write(slots, 'the beans', 'peas', 'ada', true, used)
  assert.equal(applied.option.kind, 'applied')
  const changed = text.replace('the beans', 'roots')
  write(slots, 'peas', 'roots', 'ben', true, changed)
  write(slots, 'roots', 'seeds', 'ada', false, changed)
  const shown = presentSlot(slot, { text: changed })
  assert.equal(shown.options.filter(o => o.source === 'peas').length, 1)
  assert.equal(shown.options.find(o => o.is_live).author_name, 'ben')
})

test('opposite rankings tie, favoring live, and two first choices credit both voters', () => {
  const { slot, option } = write([], 'the beans', 'peas')
  const ids = new Set(['live', option.option_id])
  const vote = (name, ranking) => recordRanking(slot, { voter_id: 'fleet:' + name, voter_name: name, ranking }, ids)
  vote('ada', [option.option_id, 'live'])
  vote('ben', ['live', option.option_id])
  assert.equal(presentSlot(slot, { text }).options[0].option_id, 'live')
  vote('ben', [option.option_id])
  const shown = presentSlot(slot, { text })
  assert.equal(shown.top_attribution, '#1 by ada, ben')
  assert.equal(shown.options[0].option_id, option.option_id)
})
