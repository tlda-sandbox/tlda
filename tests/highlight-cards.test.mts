import assert from 'node:assert/strict'
import test from 'node:test'
import { continuesPassage, excerptContext, highlightExcerpt, passageSettled, shiftedStart, speechSegment, spokenComments, type Segment } from '../src/highlightCards.ts'
import { appendTranscript, highlightTranscript } from '../src/voiceTranscript.ts'
import { formatHighlight } from '../mcp-server/format-annotation.mjs'

const mark = (...lines: Array<[number, string, number, number]>) => ({
  sourceLines: lines.map(([line, content, hlStart, hlEnd]) =>
    ({ anchored: true, file: 'paper.tex', line, content, highlighted: true, hlStart, hlEnd })),
})

test('an ambiguous TeX match cannot replace the printed passage or offer a jump to the preamble', () => {
  const words = 'We show that the estimator admits'
  const source = { file: 'paper.tex', anchored: true, line: 1, highlighted: true }
  const bad = { highlightText: words, highlightedText: '\\documentclass{article}', sourceLines: [{ ...source, ambiguous: true }] }
  assert.deepEqual(highlightExcerpt(bad), { passage: words, uncertain: true, hasSource: false })
  const good = { highlightText: 'x', highlightedText: '$x$', sourceLines: [{ ...source, line: 20 }] }
  assert.deepEqual(highlightExcerpt(good), { passage: '$x$', uncertain: false, hasSource: true })
  assert.equal(highlightExcerpt({ ...good, sourceDetached: true }).hasSource, false)
})

test('a card locates the marked letters without moving its anchor to an earlier occurrence', () => {
  const line = 'First topics and then more topics for this class'
  const start = line.lastIndexOf('topics')
  const selected = mark([6, line, start - 1, start + 7])
  assert.deepEqual(excerptContext(selected, 'topics'), { before: 'then more ', after: ' for this' })
  assert.deepEqual(excerptContext(mark([6, line, start + 1, start + 6]), 'opics'), { before: 'more t', after: ' for this' })
  assert.equal(excerptContext(selected, 'different'), null)
  assert.equal(excerptContext({ sourceLines: [] }, 'topics'), null)
  assert.equal(selected.sourceLines[0].hlStart, start - 1)
})

test('a stroke continues the last one only where its source starts where that one stopped', () => {
  const line = 'The estimator is consistent, and its variance is bounded.'
  const first = mark([4, line, 4, 27])
  assert.equal(continuesPassage(first, mark([4, line, 29, 57])), true, 'the next words, past a comma')
  assert.equal(continuesPassage(first, mark([4, line, 38, 57])), false, 'a skipped phrase on the same line')
  const end = mark([4, line, 4, line.length])
  assert.equal(continuesPassage(end, mark([5, 'under the stated model.', 0, 9])), true, 'across a line break')
  assert.equal(continuesPassage(end, mark([5, 'under the stated model.', 10, 22])), false, 'past the start of the next line')
  assert.equal(continuesPassage(first, mark([5, 'under the stated model.', 0, 9])), false, 'the rest of the line was left')
  assert.equal(continuesPassage(end, mark([6, 'Later.', 0, 6])), false, 'two lines on')
  assert.equal(continuesPassage(first, { sourceLines: [] }), false, 'no matched text')
  assert.equal(passageSettled({}), false)
  assert.equal(passageSettled({ sourceLines: [] }), true)
  assert.equal(passageSettled({ unresolved: true }), true)
})

test('speech keeps the marks it was said about, and words in flight stay before a split', () => {
  const segments: Segment[] = [
    { start: 0, on: 'shape:a', passages: ['shape:a'], createdAt: 1 },
    { start: 10, on: 'shape:b', passages: ['shape:a', 'shape:b'], createdAt: 2 },
    { start: 20, on: 'shape:b', passages: ['shape:b', 'shape:a'], createdAt: 3 },
    { start: 30, on: 'shape:b', passages: ['shape:b'], createdAt: 4 },
  ]
  const text = 'About a.  Both one. Both two. Only b.'
  const comments = spokenComments(text, segments)
  assert.deepEqual(comments.map(c => [c.on, c.passages, c.text, c.parts.length]), [
    ['shape:a', ['shape:a'], 'About a.  ', 1],
    ['shape:b', ['shape:a', 'shape:b'], 'Both one. Both two. ', 2],
    ['shape:b', ['shape:b'], 'Only b.', 1],
  ])
  assert.deepEqual(spokenComments(text, segments.slice(0, 2), 15).map(c => c.text), ['About a.  ', 'Both '])
  // An interim word replaced at the split finishes in the earlier segment.
  assert.equal(shiftedStart(10, 8, 12, 6), 14)
  assert.equal(shiftedStart(10, 10, 10, 5), 10)
  assert.equal(shiftedStart(10, 12, 14, 0), 10)
  assert.equal(shiftedStart(10, 2, 4, 5), 13)
})

test('a final correcting words from before Merge or Unmerge keeps their original passages', () => {
  const alone = { start: 0, on: 'b', passages: ['b'], createdAt: 1 }
  const pair = { start: 8, on: 'b', passages: ['a', 'b'], createdAt: 2 }
  const segments = [alone, pair]
  assert.equal(speechSegment(segments, 3), alone)
  pair.start = shiftedStart(pair.start, 3, 8, 7)
  assert.equal(speechSegment(segments, 10), pair)
  const separate = { ...alone, start: 16, createdAt: 3 }
  segments.push(separate)
  assert.equal(speechSegment(segments, 12), pair)
  assert.equal(speechSegment(segments, Infinity), separate)
  segments.push({ ...pair, start: 16, createdAt: 4 })
  assert.equal(speechSegment(segments, 16), segments[3])
})

test('the transcript files speech after a merge under both passages', async t => {
  const turns: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const { destination, highlightId, text } = JSON.parse(String(options.body)).turns[0]
    turns.push([destination, highlightId, text].join(' / '))
    return new Response('{}')
  })
  const alone = highlightTranscript('shape:b')
  const pair = highlightTranscript('shape:b')
  const writes = [
    appendTranscript('paper', 'Me', alone.destination, 'Only the equation.'),
    appendTranscript('paper', 'Me', pair.destination, 'These disagree.'),
  ]
  alone.finish(['The equation'], true, 'shape:b')
  pair.finish(['The claim', 'The equation'], true, 'shape:b')
  await Promise.all(writes)
  assert.deepEqual(turns, [
    'Highlight “The equation” / shape:b / Only the equation.',
    'Highlights “The claim” + “The equation” / shape:b / These disagree.',
  ])
})

test('an agent sees merged partners and which comments were said about the pair', () => {
  const text = formatHighlight({
    highlightText: 'The equation',
    mergedWith: ['shape:a'],
    voiceComments: [
      { author: 'Reader', text: 'Only the equation.' },
      { author: 'Reader', text: 'These disagree.', passages: ['shape:a', 'shape:b'] },
    ],
  })
  assert.match(text, /⟦The equation⟧\n {2}merged with shape:a\n {2}Reader · Only the equation\.\n {2}Reader · These disagree\. \[about shape:a \+ shape:b\]/)
})
