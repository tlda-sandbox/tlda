import { test } from 'node:test'
import assert from 'node:assert/strict'
import { countPapers, matchesTags, reviewSummary } from '../src/paperIndexModel.ts'
import { indexResults } from '../server/lib/index-lean.mjs'
import { ownsReview, ordinaryPreferences, reviewKey } from '../shared/index-review.mjs'

test('paper filters intersect and distinguish unknown from an explicit no', () => {
  const tags = {
    main: { kind: 'Paper', arxiv: true },
    copy: { kind: 'Paper', samePaperAs: 'main' },
    deck: { kind: 'Class' },
    scratch: { kind: 'Scratch' },
  } as const
  const items = { ...tags, main: { ...tags.main, tags: ['Inference', 'Flying blind'] } }
  assert.equal(countPapers(Object.keys(items), items), 1)
  assert.equal(countPapers(['copy'], items), 1)
  const filter = { kind: 'Paper', arxiv: 'On arXiv' } as const
  assert.ok(matchesTags({ ...filter, tags: ['Inference', 'Flying blind'] }, items.main))
  assert.ok(!matchesTags({ ...filter, tags: ['Other'] }, items.main))
  assert.ok(!matchesTags({ arxiv: 'Not on arXiv' }, items.copy))
  assert.ok(matchesTags({ arxiv: 'Not on arXiv' }, { kind: 'Paper', arxiv: false }))
  assert.ok(matchesTags({ arxiv: 'arXiv unknown' }, items.copy))
  assert.ok(!matchesTags({ arxiv: 'arXiv unknown' }, items.deck))
  const submitted = { ...items.main, submitted: true }
  assert.ok(matchesTags({ ...filter, submitted: 'Submitted' }, submitted))
  assert.ok(!matchesTags({ arxiv: 'Not on arXiv', submitted: 'Submitted' }, submitted))
  assert.ok(matchesTags({ ...filter, submitted: 'Not submitted' }, { ...items.main, submitted: false }))
  assert.ok(!matchesTags({ submitted: 'Not submitted' }, items.copy))
  assert.ok(matchesTags({ submitted: 'Submission unknown' }, items.copy))
  assert.ok(!matchesTags({ submitted: 'Submission unknown' }, items.deck))
  assert.ok(!matchesTags({ kind: 'Paper' }, items.scratch))
  assert.ok(matchesTags({ kind: 'Untagged' }, {}))
})

test('review changes with the statements and cited premises, independently of other edits', () => {
  const theorem = { kind: 'theorem', print: { status: 'matched' }, check: { statement: 'a → b', status: 'checked' } }
  const first = { key: 'a', kind: 'claim', label: 'a', line: 1, endLine: 1, file: 'paper.tex', lean: { blocks: [theorem] }, cites: ['h'] }
  const second = { ...first, key: 'b', label: 'b', line: 2, endLine: 2, cites: [] }
  const premise = { ...first, key: 'h', kind: 'assumption', line: 3, endLine: 3 }
  const results = (text: string, last = second) => indexResults([first, premise, { key: 'a', repeat: true }, last],
    new Map([['paper.tex', Buffer.from(text)]]))
  const initial = results('A\nB\nH\nThanks')
  const approvals = { a: initial[0], b: initial[1] }
  assert.equal(initial.length, 2)
  assert.ok(reviewSummary(results('A\nB\nH\nThanks again'), approvals).approved)
  for (const changed of ['A changed\nB\nH', 'A\nB\nH changed']) {
    const rows = results(changed)
    assert.ok(!reviewSummary(rows, approvals).approved)
    assert.ok(reviewSummary([rows[1]], approvals).approved)
    assert.ok(matchesTags({ lean: 'Needs review' }, { kind: 'Paper' }, { results: rows }, approvals))
  }
  for (const status of ['stale', 'partial', 'check-failed', 'not-checked']) {
    const rows = results('A\nB\nH', { ...second, lean: { blocks: [{ ...theorem, check: { ...theorem.check, status } }] } })
    assert.equal(reviewSummary(rows, approvals).checked, 1)
    assert.ok(!reviewSummary(rows, approvals).verified)
  }
  assert.ok(!reviewSummary([]).verified)
  for (const status of ['unplaced', 'differs', 'commentary', '']) {
    const rows = results('A\nB\nH', { ...second, lean: { blocks: [{ ...theorem, print: { status } }] } })
    assert.deepEqual(reviewSummary(rows, approvals), { checked: 1, verified: false, approved: false, needsReview: true })
  }
  assert.equal(reviewSummary(results('A\nB\nH', { ...second, lean: { blocks: [] } })).checked, 1)
})

test('only the connected reader can approve, and ordinary prefs omit reviews', () => {
  assert.ok(ownsReview({ _tldaHumanId: 'reader' }, 'reader'))
  assert.ok(!ownsReview({ _tldaHumanId: 'reader', _tldaAgentId: 'agent' }, 'reader'))
  assert.ok(!ownsReview({ _tldaHumanId: 'other' }, 'reader'))
  assert.deepEqual(ordinaryPreferences({ [reviewKey('a')]: {}, theme: 'dark' }), { theme: 'dark' })
})
