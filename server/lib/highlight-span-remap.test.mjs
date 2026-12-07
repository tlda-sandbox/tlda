import assert from 'node:assert/strict'
import test from 'node:test'
import { findHighlightSpanInSource } from './synctex-query.mjs'
import { formatHighlight, resolveHighlightMeta } from '../../mcp-server/format-annotation.mjs'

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
