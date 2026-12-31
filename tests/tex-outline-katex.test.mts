// Math in outlines, drawn with KaTeX (`src/texOutlineMath.ts`).
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  findOutlineMathSpans,
  renderOutlineMathHtml,
} from '../src/texOutlineMath'

test('findOutlineMathSpans parses inline/display math while ignoring escaped dollars, inline code, and unmatched delimiters', () => {
  const sample = [
    '# Title with $\\hat P$ {#h1}',
    '- Compute $a * b$ and \\(x + y\\) for \\$5 (`$not_math$`). {#p1 .lead .locked}',
    '- Costs $5 and $10 with unmatched $open here. {#p2}',
    '- Single-line display: $$\\sum_{i=1}^n w_i = 1$$ and \\[z = 0\\]. {#p3}',
    '- $$ {#d1}',
    '  | \\hat P = \\sum_i w_i',
    '  | $$',
    '- Escaped backslash before math: \\\\$k$. {#p4}',
  ].join('\n')

  const spans = findOutlineMathSpans(sample)
  assert.deepEqual(
    spans.map(s => [s.tex, s.displayMode]),
    [
      ['\\hat P', false],
      ['a * b', false],
      ['x + y', false],
      ['\\sum_{i=1}^n w_i = 1', true],
      ['z = 0', true],
      ['\\hat P = \\sum_i w_i', true],
      ['k', false],
    ],
  )
})

test('renderOutlineMathHtml expands paper preamble macros', () => {
  const html = renderOutlineMathHtml('\\myest', false, { '\\myest': '\\widehat{\\theta}' })
  assert.ok(html && html.includes('class="katex"'), 'renders KaTeX markup')
  assert.ok(html.includes('θ'), 'expands custom preamble macro')
  assert.equal(renderOutlineMathHtml('   ', false, {}), null)
})
