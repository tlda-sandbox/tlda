import assert from 'node:assert/strict'
import test from 'node:test'
import { markdownMarkup, onlyInput, paperOutline, texInputs, texMarkup, texMathSpans } from '../src/shapes/source-editor-paper-outline'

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

test('a file brought in stays a row at every depth, and only from the part that is printed', () => {
  const source = [
    '\\documentclass{article}', '\\input{macros}', '\\begin{document}', 'Some words. More words.', '',
    '\\input{sections/beds}', '% \\input{sections/old}', '\\include{sections/shed}', '',
    '\\section{End}', 'Last words. The end.', '\\end{document}',
  ].join('\n')
  assert.deepEqual(texInputs(source).map(input => input.path), ['sections/beds', 'sections/shed'])
  for (const depth of [1, 2, 3, 4] as const) {
    const shown = visible(source, paperOutline(source, 'main.tex', depth).ranges)
    assert.match(shown, /\\input\{sections\/beds\}/)
    assert.match(shown, /\\include\{sections\/shed\}/)
  }
})

test('the picker shows the section a link named by its title or label', () => {
  const source = '\\section{Beds}\nOne.\n\\section{Shed}\\label{sec:shed}\nTwo.'
  const { sections } = paperOutline(source, 'body.tex', 4)
  assert.equal(paperOutline(source, 'body.tex', 4, 'Shed').scope, sections[1].value)
  assert.equal(paperOutline(source, 'body.tex', 4, 'sec:shed').scope, sections[1].value)
  assert.equal(paperOutline(source, 'body.tex', 4).scope, '')
})

test('math in a TeX file: inline, displayed and aligned, not in comments, prices or an unclosed dollar', () => {
  const source = 'It costs \\$5 for $a_i$ % not $b$\n\\begin{align}\\label{x} a&=b\\\\ c&=d \\end{align}\nand \\(z\\). $x\n\ny$'
  assert.deepEqual(texMathSpans(source).map(span => [source.slice(span.from, span.to).slice(0, 5), span.tex, span.displayMode]), [
    ['$a_i$', 'a_i', false],
    ['\\begi', '\\begin{aligned}a&=b\\\\ c&=d\\end{aligned}', true],
    ['\\(z\\)', 'z', false],
  ])
})

test('a row reads as clean text, and unfinished typing does not stop it', () => {
  const clean = (source: string) => {
    let text = '', last = 0
    for (const { from, to, text: shown = '' } of texMarkup(source).markup) {
      assert.ok(from >= last)
      text += source.slice(last, from) + shown
      last = to
    }
    return text + source.slice(last)
  }
  assert.equal(clean('\\section*[short]{Beds {\\em and} sheds}\\label{sec:beds}'), 'Beds {\\em and} sheds')
  assert.equal(clean('\\begin{thm}[Slutsky]\\label{thm:a}\nWords.\n\\end{thm}'), 'Theorem (Slutsky)\nWords.\n')
  assert.equal(clean('\\begin{itemize}\n\\item One\n\\end{itemize}'), '\n• One\n')
  assert.equal(clean('\\begin{figure}[htbp] % \\label{no}'), 'Figure % \\label{no}')
  assert.equal(clean('\\begin{tabular}{ll} \\begin{lemma} \\section{Half'), '\\begin{tabular}{ll} Lemma \\section{Half')
  const { titles } = texMarkup('\\subsection{Beds}')
  assert.deepEqual(titles, [{ from: 12, to: 16, rank: 2 }])
})

test('Markdown headings lose their marks, not in code or front matter', () => {
  const source = '---\n# not: this\n---\n# Beds {#sec-beds}\n```\n# nor this\n```\n## Shed'
  assert.deepEqual(markdownMarkup(source).titles.map(({ from, to, rank }) => [source.slice(from, to), rank]), [['Beds', 1], ['Shed', 2]])
})

test('a file that only brings in one other is told from one that says something', () => {
  assert.equal(onlyInput('\\documentclass{article}\n\\title{A long title}\n\\begin{document}\n\\maketitle\n\\input{body}\n\\bibliography{refs}\n\\end{document}'), 'body')
  assert.equal(onlyInput('Some words first.\n\\input{body}'), null)
  assert.equal(onlyInput('\\section{Beds}\n\\input{body}'), null)
  assert.equal(onlyInput('\\input{a}\n\\input{b}'), null)
})

test('text that is commented out folds into the row above, in one piece', () => {
  const source = '\\section{Beds}\n% old words\n\n%   more of them\n\n% outline: The new words\nNew words. 5\\% of them.\n% a last remark'
  assert.equal(visible(source, paperOutline(source, 'body.tex', 4).ranges),
    '\\section{Beds}\n\n% outline: The new words\nNew words. 5\\% of them.')
})
