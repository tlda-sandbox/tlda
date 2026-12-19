import assert from 'node:assert/strict'
import test from 'node:test'
import { findHighlightSpanInSource, rankSourceSpanCandidates } from './synctex-query.mjs'
import { formatHighlight, resolveHighlightMeta } from '../../mcp-server/format-annotation.mjs'

test('an inserted paragraph cannot move a highlight to an identical line at the old position', () => {
  const sentence = 'This follows for free.'
  const lines = ['A new paragraph.', '', sentence, '', sentence]
  const range = { hlStart: 13, hlEnd: 21 }
  const find = (neighbors = []) => findHighlightSpanInSource(lines, 3, 'for free', sentence, { ...range, neighbors })
  assert.equal(find(), null)
  assert.equal(find([{ offset: -2, content: sentence }])?.startLine, 5)
  assert.equal(find([{ offset: -2, content: 'A new paragraph.' }])?.startLine, 3)
  lines[2] = 'Different.'
  assert.equal(find()?.startLine, 5)
})

test('a full phrase at the left of the last wrapped line beats a nearer partial match', () => {
  const sourceLine = 'One application. ' + 'More words. '.repeat(60) + 'The application at hand.'
  const highlightText = 'application at hand.'
  const result = rankSourceSpanCandidates({
    sourceLine, highlightText, fragmentTexts: ['a', 'ppli', 'cati', 'o', 'n', 'at', 'hand.'],
    lineRecords: [{ x: 0 }, { x: 500 }], hitRange: { minX: 0, maxX: 90 },
  })
  assert.equal(result.ambiguous, false)
  assert.equal(result.candidates[0].start, sourceLine.lastIndexOf(highlightText))
  assert.equal(result.candidates[0].end, sourceLine.length)
})

test('a passage following adjacent TeX commands retains its source offsets and selected punctuation', () => {
  const sourceLine = '\\noindent\\textbf{Keywords:} linear models, estimation'
  for (const suffix of ['', ',']) {
    const highlightText = 'linear models' + suffix
    const result = rankSourceSpanCandidates({
      sourceLine, highlightText, fragmentTexts: ['line', 'ar', 'mod', 'els' + suffix],
    })
    assert.equal(result.ambiguous, false)
    const { start, end } = result.candidates[0]
    assert.equal(sourceLine.slice(start, end), highlightText)
  }
})

test('findHighlightSpanInSource tracks shifted lines, context disambiguation, wrapped .tex lines, and deletions', () => {
  const lines = [
    '\\section{Intro}',
    'First occurrence of the key lemma in intro.',
    ...Array.from({ length: 25 }, (_, i) => `Filler line ${i + 1}.`),
    'In the main proof, the key lemma',
    'yields the bound directly.',
  ]

  // 1) Shifted +20 lines with repeated phrase disambiguated by context & proximity
  const m1 = findHighlightSpanInSource(lines, 24, 'the key lemma', 'In the main proof, the key lemma')
  assert.ok(m1)
  assert.equal(m1.startLine, 28)
  assert.equal(m1.endLine, 28)
  assert.equal(lines[m1.startLine - 1].slice(m1.startCol, m1.endCol), 'the key lemma')

  // 2) Single-line highlight whose .tex source was wrapped onto two lines
  const m2 = findHighlightSpanInSource(lines, 28, 'the key lemma yields the bound')
  assert.ok(m2)
  assert.equal(m2.startLine, 28)
  assert.equal(m2.endLine, 29)
  assert.equal(lines[27].slice(m2.startCol), 'the key lemma')
  assert.equal(lines[28].slice(0, m2.endCol), 'yields the bound')

  // 3) Deleted / rewritten source text returns null (triggers detached state)
  const m3 = findHighlightSpanInSource(lines, 28, 'completely removed sentence')
  assert.equal(m3, null)
})

test('findHighlightSpanInSource disambiguates repeated substrings with offsets/context and detaches when selected occurrence is deleted', () => {
  const para = 'The first estimate is noisy, and the second estimate is biased.'
  assert.equal(para.slice(44, 52), 'estimate')

  // 1) Unchanged paragraph shifted down: keeps saved second occurrence [44, 52), NOT [10, 18)
  const shifted = ['\\section{Results}', 'New intro paragraph.', '', para]
  const mUnchanged = findHighlightSpanInSource(shifted, 2, 'estimate', para, { hlStart: 44, hlEnd: 52 })
  assert.ok(mUnchanged)
  assert.equal(mUnchanged.startLine, 4)
  assert.equal(mUnchanged.startCol, 44)
  assert.equal(mUnchanged.endCol, 52)

  // 2) Wrapped / edited paragraph preserving positive context around 2nd occurrence
  const wrapped = [
    'After adding a prefix, the first estimate is noisy,',
    'and the second estimate is biased.',
  ]
  const mWrapped = findHighlightSpanInSource(wrapped, 1, 'estimate', para, { hlStart: 44, hlEnd: 52 })
  assert.ok(mWrapped)
  assert.equal(mWrapped.startLine, 2)
  assert.equal(wrapped[1].slice(mWrapped.startCol, mWrapped.endCol), 'estimate')

  // 3) Second occurrence deleted while first survives -> must detach (null), NOT jump to first!
  const deletedClause = ['The first estimate is noisy.']
  assert.equal(findHighlightSpanInSource(deletedClause, 1, 'estimate', para, { hlStart: 44, hlEnd: 52 }), null)

  const replacedWord = ['The first estimate is noisy, and the second estimator is biased.']
  assert.equal(findHighlightSpanInSource(replacedWord, 1, 'estimate', para, { hlStart: 44, hlEnd: 52 }), null)

  // 4) Changed text with multiple occurrences and no positive context -> detach (null)
  const ambiguous = ['Alpha estimate beta, gamma estimate delta.']
  assert.equal(findHighlightSpanInSource(ambiguous, 1, 'estimate', para, { hlStart: 44, hlEnd: 52 }), null)
})

test('resolveHighlightMeta and formatHighlight prefer sourceLines span over legacy cluster sourceAnchor', () => {
  const meta = {
    sourceAnchor: { anchored: true, file: 'main.tex', line: 50 }, // stale/legacy cluster line
    highlightText: 'fallback text',
    sourceLines: [
      { anchored: true, file: 'sections/proof.tex', line: 74, content: 'Context above.', highlighted: false },
      { anchored: true, file: 'sections/proof.tex', line: 75, content: 'Thus Theorem 3 holds by induction.', highlighted: true, hlStart: 5, hlEnd: 20 },
    ],
    addressed: true,
    sourceDetached: false,
  }

  const resolved = resolveHighlightMeta(meta)
  assert.equal(resolved.sourceLine, 75, 'uses highlighted sourceLines line instead of stale sourceAnchor line 50')
  assert.equal(resolved.sourceFile, 'sections/proof.tex')
  assert.equal(resolved.highlightedText, 'Thus ⟦Theorem 3 holds⟧ by induction.')
  assert.equal(resolved.addressed, true)
  assert.equal(resolved.sourceDetached, false)

  const formatted = formatHighlight({
    color: 'yellow',
    sortLine: resolved.sourceLine,
    sourceFile: resolved.sourceFile,
    highlightedText: resolved.highlightedText,
    sourceDetached: false,
  })
  assert.match(formatted, /\[highlight\] yellow L75 sections\/proof\.tex/)
  assert.match(formatted, /Thus ⟦Theorem 3 holds⟧ by induction\./)

  const detachedFormatted = formatHighlight({
    color: 'yellow',
    sortLine: resolved.sourceLine,
    sourceFile: resolved.sourceFile,
    highlightedText: resolved.highlightedText,
    sourceDetached: true,
  })
  assert.match(detachedFormatted, /\[detached\]/)
})
