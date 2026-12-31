import assert from 'node:assert/strict'
import test from 'node:test'
import { paperOutline } from '../src/shapes/source-editor-paper-outline'

// A fold is just an interval in the open document. Inspect exactly what
// those intervals cover, including the text on both sides of the cursor.
function visible(source: string, ranges: Array<{ from: number; to: number }>) {
  let last = 0
  let text = ''
  for (const { from, to } of ranges) {
    assert.ok(last <= from && from < to && to <= source.length)
    text += source.slice(last, from)
    last = to
  }
  return text + source.slice(last)
}

test('TeX uses the paragraph handle or first sentence at depth three, with offsets in the draft', () => {
  const source = [
    '\\section{Seeds 🌱}', 'A first sentence. Another sentence.', '',
    '% outline: Next paragraph', 'The body. More body.', '',
    '\\subsection{Soil}', 'One last sentence.',
  ].join('\n')
  const at = (depth: 1 | 3 | 4) => visible(source, paperOutline(source, 'notes.tex', depth).ranges)
  assert.equal(at(3), [
    '\\section{Seeds 🌱}', 'A first sentence.', '',
    '% outline: Next paragraph', '', '\\subsection{Soil}', 'One last sentence.',
  ].join('\n'))
  assert.equal(at(1), '\\section{Seeds 🌱}\n\n\\subsection{Soil}')
  assert.equal(at(4), source)
})

test('generated section choices and literal titles select different spans of the same buffer', () => {
  const source = '\\section{One}\nFirst.\n\\section{@h1}\nSecond.'
  const { sections } = paperOutline(source, 'body.tex', 4)
  assert.equal(sections[0].value, '@@h1')
  const first = paperOutline(source, 'body.tex', 4, sections[0].value)
  const second = paperOutline(source, 'body.tex', 4, '@h1')
  assert.equal(visible(source, first.ranges), '\\section{One}\nFirst.')
  assert.equal(visible(source, second.ranges), '\n\\section{@h1}\nSecond.')
  assert.throws(() => paperOutline(source, 'body.tex', 3, 'Deleted'), /matched 0 headings/)
})

test('Markdown accepts the same label, generated selector and nested section as the reader', () => {
  const source = '# First\nHello.\n\n# Later {#later}\nSecond.\n\n## More\nMore.\n\n# Last\nEnd.'
  const scope = paperOutline(source, 'notes.md', 4, '#later')
  assert.deepEqual(scope.sections.map(s => s.title), ['First', 'Later', 'More', 'Last'])
  assert.deepEqual(scope, paperOutline(source, 'notes.md', 4, scope.sections[1].value))
  assert.equal(source.slice(scope.start, scope.end), '# Later {#later}\nSecond.\n\n## More\nMore.')
  assert.equal(visible(source, scope.ranges).trim(), source.slice(scope.start, scope.end))
})
