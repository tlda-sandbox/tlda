import assert from 'node:assert/strict'
import test from 'node:test'
import { closeOpenBlocks, matchRevisions, parseBlocks } from '../src/core/blocks.mjs'
import { canMergeCells, createNotebookDocument, mergedCellSource, splitCellSource } from '../src/core/notebook-document.mjs'

const kinds = text => parseBlocks(text).children.map(block => block.kind)
const lines = (...rows) => rows.join('\n')

test('blocks cover their own lines and nothing else', () => {
  const text = lines('---', 'title: x', '---', '', '# One', '', 'Text', 'more', '', '- a', '', '  still a', '- b', '', '| x | y |', '|---|---|', '| 1 | 2 |', '', ': Caption', '',
    '```{r}', '#| label: fit', '#| include: false', 'x <- 1', '```', '', '<!-- note', 'two -->', '', '::: {#ans-q .callout-answer}', 'Answer', '', '```{r}', 'y', '```', ':::')
  const { children, unclosed, strayClose } = parseBlocks(text)
  assert.deepEqual(kinds(text), ['front', 'heading', 'paragraph', 'list', 'table', 'cell', 'comment', 'div'])
  assert.deepEqual([unclosed, strayClose], [[], []])
  const rows = text.split('\n')
  for (const block of children) assert.equal(rows.slice(block.start, block.end).join('\n'), block.raw)
  const cell = children[5]
  assert.deepEqual([cell.label, cell.include, cell.code], ['fit', false, 'x <- 1'])
  assert.deepEqual(children[7].children.map(block => block.kind), ['paragraph', 'cell'])
})

test('a paragraph with displayed equations is edited in parts and stays one paragraph', () => {
  const text = lines('Before', '$$', 'x = 1', '$$', 'after it.', '', 'Next')
  const [run] = parseBlocks(text).children
  assert.equal(run.kind, 'run')
  assert.deepEqual(run.children.map(part => part.kind), ['paragraph', 'math', 'paragraph'])
  const doc = createNotebookDocument(text)
  const equation = doc.blocks[0].children[1]
  assert.equal(doc.splice(equation.start, equation.end, '$$\nx = 2\n$$'), text.replace('x = 1', 'x = 2'))
  assert.equal(doc.splice(equation.start, equation.end, '- a list'), lines('Before', '', '- a list', '', 'after it.', '', 'Next'))
})

test('a claim with an ID that goes around an equation keeps its paragraph whole', () => {
  const kind = (...text) => parseBlocks(lines(...text)).children[0].kind
  assert.equal(kind('[If $r$ has', '$$', 'x \\le r', '$$', 'then [it is](#there)]{#clm-radius}, and more.'), 'paragraph')
  assert.equal(kind('[If $x$ [(Lean)](#lean),', '$$', 'x', '$$]{#clm-x}', 'So.'), 'paragraph')
  assert.equal(kind('[A claim]{#clm-a}, and', '$$', '[0, 1]', '$$', 'then [another]{#clm-b}.'), 'run')
})

test('half-typed fences and stray closers cannot swallow or end what surrounds them', () => {
  const doc = createNotebookDocument(lines('::: {#ans-q .callout-answer}', 'mine', ':::', '', 'theirs'), { lockedByDefault: true })
  const [answer] = doc.blocks
  for (const typed of ['```{r}\nx <- 1', '$$x', ':::', '<!-- half', '::: {.note}\nopen']) {
    const next = parseBlocks(doc.splice(answer.children[0].start, answer.children[0].end, typed))
    assert.equal(next.children.at(-1).raw, 'theirs', typed)
    assert.equal(next.children.length, 2, typed)
  }
  assert.equal(closeOpenBlocks('plain'), 'plain')
})

test('everything is locked in a homework except its answers', () => {
  const text = lines('Question', '', '::: {#ans-q .callout-answer}', 'mine', ':::', '', '::: {.unlocked}', 'open', ':::', '', '```{r}', '#| locked: true', 'given', '```')
  const locks = options => {
    const doc = createNotebookDocument(text, options)
    return doc.all().filter(block => !block.children).map(block => doc.isLocked(block))
  }
  assert.deepEqual(locks({ lockedByDefault: true }), [true, false, false, true])
  assert.deepEqual(locks(), [false, false, false, true])
})

test('chunks split and merge without losing code or options', () => {
  const [cell] = parseBlocks(lines('```{r}', '#| label: a', '#| fig-width: 4', 'one', 'two', '```')).children
  const [head, tail] = splitCellSource(cell, 4)
  const [first, second] = parseBlocks(`${head}\n\n${tail}`).children
  assert.deepEqual([first.code, second.code, first.label, second.label], ['one', 'two', 'a', null])
  assert.ok(canMergeCells(first, second))
  assert.equal(mergedCellSource(first, second), cell.raw)
  const [plain, wide] = parseBlocks(lines('```{r}', 'x', '```', '', '```{r}', '#| fig-width: 9', 'y', '```')).children
  assert.equal(canMergeCells(plain, wide), false)
})

test('a revision keeps every block it did not change, and a changed chunk keeps its place', () => {
  const before = parseBlocks(lines('A', '', '```{r}', 'x', '```', '', 'B', '', 'C')).children
  const after = parseBlocks(lines('A', '', 'New', '', '```{r}', 'x + 1', '```', '', 'B', '', 'C')).children
  const matches = matchRevisions(before, after)
  assert.deepEqual(after.map(block => before.indexOf(matches.get(block))), [0, -1, 1, 2, 3])
})

test('undo returns the exact source, with its own line endings', () => {
  const doc = createNotebookDocument('A\r\n\r\nB\r\n')
  doc.set(doc.splice(0, 1, 'Changed'))
  assert.equal(doc.text, 'Changed\r\n\r\nB\r\n')
  doc.undo()
  assert.equal(doc.text, 'A\r\n\r\nB\r\n')
  doc.redo()
  assert.equal(doc.text, 'Changed\r\n\r\nB\r\n')
})
