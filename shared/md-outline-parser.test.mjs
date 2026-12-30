import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMarkdownOutline } from './md-outline-parser.mjs'
import { defaultOutlineDepth } from './tex-outline-file.mjs'
import { formatEditableTexOutline, texOutlineEditorData } from './tex-outline.mjs'

const outline = (source, depth = 4, section = null) => formatEditableTexOutline(source,
  { depth, lock: 'none', softBreaks: true }, parseMarkdownOutline(source, { section })).trimEnd().split('\n')

const note = `---
title: "Note"
format: html
---

# What is estimated {#sec-what}

The geometric mean of the ratios. It weights sites, e.g. by area, not MPAs.
A wrapped line continues the sentence
across the break. See Fig. 2 for 0.45 versus $1.5$.

$$
\\prod_i r_i^{1/n}
$$

**1. Why it matters.** Heavily surveyed MPAs dominate! Do they?

## Details

- First point. With a second sentence.
  - Nested point one.
  - Nested point two
    continues here.
    - Deeper.
- Second point
1. Numbered. Twice.

::: {.callout-note}
Inside a div. It reads as text.
:::

\`\`\`r
x <- 1. # not a sentence. Really.
\`\`\`

| a | b |
|---|---|
| 1. x | 2. y |
`

test('prose paragraphs become a lead sentence with the rest indented under it', () => {
  assert.deepEqual(outline(note).slice(0, 8), [
    '# What is estimated {#sec-what}',
    '- The geometric mean of the ratios. {#p1 .lead}',
    '  - It weights sites, e.g. by area, not MPAs. {#s1}',
    '  - A wrapped line continues the sentence across the break. {#s2}',
    '  - See Fig. 2 for 0.45 versus $1.5$. {#s3}',
    '  - $$ {#s4}',
    '    | \\prod_i r_i^{1/n}',
    '    | $$',
  ])
})

test('a numbered bold lead-in stays one sentence, and ! and ? end sentences', () => {
  assert.deepEqual(outline(note).slice(8, 11), [
    '- **1. Why it matters.** {#p2 .lead}',
    '  - Heavily surveyed MPAs dominate! {#s5}',
    '  - Do they? {#s6}',
  ])
})

test('list items are bullets: their sentences and nested items indent under them', () => {
  assert.deepEqual(outline(note).slice(11, 22), [
    '## Details {#h2}',
    '- First point. {#p3 .lead}',
    '  - With a second sentence. {#s7}',
    '  - Nested point one. {#s8}',
    '  - Nested point two continues here. {#s9}',
    '    - Deeper. {#s10}',
    '- Second point {#p4 .lead}',
    '- 1. Numbered. {#p5 .lead}',
    '  - Twice. {#s11}',
    '- Inside a div. {#p6 .lead}',
    '  - It reads as text. {#s12}',
  ])
})

test('fenced code and tables are single rows; div fences and front matter are not rows', () => {
  const rows = outline(note)
  assert.deepEqual(rows.slice(22), [
    '- ```r {#p7 .lead}',
    '  | x <- 1. # not a sentence. Really.',
    '  | ```',
    '- | a | b | {#p8 .lead}',
    '  | |---|---|',
    '  | | 1. x | 2. y |',
  ])
  assert.ok(!rows.some(row => /:::|title: "Note"/.test(row)))
})

test('deeply nested Markdown bullets keep clean indentation with no stray continuation bars', () => {
  const deep = [
    '- Top claim',
    '  - Second level support',
    '    - Third level detail one',
    '    - Third level detail two',
    '      - Fourth level example',
  ].join('\n') + '\n'
  assert.deepEqual(outline(deep), [
    '- Top claim {#p1 .lead}',
    '  - Second level support {#s1}',
    '    - Third level detail one {#s2}',
    '    - Third level detail two {#s3}',
    '      - Fourth level example {#s4}',
  ])
})

test('defaultOutlineDepth opens .md outlines at depth 4 and whole .tex/.qmd prose at depth 3', () => {
  assert.equal(defaultOutlineDepth('scratch/after-thm1-outline.md'), 4)
  assert.equal(defaultOutlineDepth('notes/plan.markdown'), 4)
  assert.equal(defaultOutlineDepth('chapters/intro.qmd'), 3)
  assert.equal(defaultOutlineDepth('sections/approach.tex'), 3)
  assert.equal(defaultOutlineDepth('sections/approach.tex', 'Results'), 4)
  assert.equal(defaultOutlineDepth('chapters/intro.qmd', 'Overview'), 4)
})

test('depth folds to headings, then paragraph leads', () => {
  assert.deepEqual(outline(note, 1), ['# What is estimated {#sec-what}', '## Details {#h2}'])
  assert.deepEqual(outline(note, 3).filter(row => row.startsWith('- ')).map(row => row.replace(/ \{#.*$/, '')), [
    '- The geometric mean of the ratios.', '- **1. Why it matters.**', '- First point.', '- Second point',
    '- 1. Numbered.', '- Inside a div.', '- ```r', '- | a | b |',
  ])
})

test('a section is selected by its title, its {#id} or its position', () => {
  for (const section of ['Details', '@h2']) assert.equal(outline(note, 4, section)[0], '## Details {#h2}')
  for (const section of ['sec-what', '#sec-what', '@sec-what', '@h1']) {
    assert.equal(outline(note, 4, section)[0], '# What is estimated {#sec-what}')
  }
  assert.ok(!outline(note, 4, 'Details').some(row => row.includes('geometric')))
  assert.throws(() => outline(note, 4, 'Missing'), /matched 0 headings/)
})

test('explicit Markdown {#id} slugs are preserved while unlabelled or colliding headings fall back to {#hN}', () => {
  const mixed = [
    '# First {#sec-intro}',
    'Lead one.',
    '## Plain subsection',
    'Lead two.',
    '## Duplicate {#sec-intro}',
    'Lead three.',
  ].join('\n\n') + '\n'
  assert.deepEqual(outline(mixed, 1), [
    '# First {#sec-intro}',
    '## Plain subsection {#h2}',
    '## Duplicate {#h3}',
  ])
})

test('every row is a span of the file: nothing is paraphrased', () => {
  const root = parseMarkdownOutline(note)
  const { spans, source, body } = texOutlineEditorData(note, { depth: 4, lock: 'none', softBreaks: true }, root)
  const flat = text => text.replace(/\s+/g, ' ')
  for (const row of body.trimEnd().split('\n')) {
    const m = /^ *(?:#+|-) (.*) \{#([\w:.-]+)(?: \.lead)?\}$/.exec(row)
    if (!m) continue
    const [from, to] = spans[m[2]]
    assert.ok(flat(source.slice(from, to)).includes(flat(m[1])), row)
  }
})

test('code, links and dollar amounts do not split a sentence', () => {
  const text = 'Run `a. b` then see [the docs. Really](https://x.example/a.b. c) for $5. and $6. Costs rose.\n'
  assert.deepEqual(outline(text), [
    '- Run `a. b` then see [the docs. Really](https://x.example/a.b. c) for $5. and $6. {#p1 .lead}',
    '  - Costs rose. {#s1}',
  ])
})
