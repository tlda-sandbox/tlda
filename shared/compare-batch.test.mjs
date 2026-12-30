import test from 'node:test'
import assert from 'node:assert/strict'
import { compareBatchMessage, parseCompareBatch } from './compare-batch.mjs'

const one = `## Shorten {#cut .edit}

### Before {.before}

` + '```tex\n  We water \\citep{fern}.\n```' + `

### Drop citation {.option why="Avoids repetition."}
We water.
`
const two = `## Timing {.edit file="note.md" why="Give the time."}
### Before {.before}
At night.
### Option A {.option}
At dusk.
### Earlier {.option why="For visibility."}
~~~
At dawn.
~~~
`
const document = `# Part {file="book.tex"}\n${one}\n${two}`

test('a selected edit keeps the enclosing file and verbatim fenced source', () => {
  const expected = [{ title: 'Shorten', before: '  We water \\citep{fern}.', file: 'book.tex', apply: false, edited: false,
    options: [{ title: 'Drop citation', why: 'Avoids repetition.', after: 'We water.' }] }]
  for (const selector of ['cut', '#cut', '#part > .edit#cut']) {
    assert.deepEqual(parseCompareBatch(document.replaceAll('\n', '\r\n'), { selector, file: 'fallback.tex' }), expected)
  }
  assert.equal(parseCompareBatch(one, { file: 'fallback.tex' })[0].file, 'fallback.tex')
  assert.equal(parseCompareBatch('# Top {file=a}\n## Sub {file=b}\n' + one.replaceAll('##', '###'))[0].file, 'b')
})

test('overlapping selections keep document order, local overrides and all alternatives', () => {
  const edits = parseCompareBatch(document, { selector: '#timing, #part', file: 'fallback.tex' })
  assert.deepEqual(edits.map(e => e.file), ['book.tex', 'note.md'])
  assert.deepEqual(edits[1].options.map(o => [o.why, o.after]), [['Give the time.', 'At dusk.'], ['For visibility.', 'At dawn.']])
  const [plain] = parseCompareBatch(one.replace(' why="Avoids repetition."', ''), { file: 'a', edited: true })
  assert.equal(plain.options[0].why, 'Drop citation')
  assert.equal(plain.edited, true)
})

test('only a single outer fence is removed and an empty option can specify a cut', () => {
  const body = '~~~\nA\n~~~\n\n~~~\nB\n~~~'
  for (const replacement of ['', body, '  A\n\n  B  ']) {
    const [edit] = parseCompareBatch(one.replace('We water.\n', replacement + '\n'), { file: 'a' })
    assert.equal(edit.options[0].after, replacement)
  }
})

test('edit modes come from the call or the edit and only one option can be applied', () => {
  const parse = (attr, args = {}) => parseCompareBatch(one.replace('.edit', '.edit ' + attr), { file: 'a', ...args })[0]
  assert.equal(parse('apply=true').apply, true)
  assert.equal(parse('edited=true').edited, true)
  assert.equal(parse('edited=true', { edited: false }).edited, false)
  assert.equal(parse('', { apply: true }).edited, true)
  assert.throws(() => parse('edited=false', { apply: true }), /conflicts/)
  assert.throws(() => parse('apply=true', { edited: false }), /conflicts/)
  for (const args of [{ edited: true }, { apply: true }]) assert.throws(() => parseCompareBatch(two, args), /Timing.*exactly one \{.option\}/)
})

test('structural errors name the selection or offending heading before any file reads', () => {
  assert.throws(() => parseCompareBatch(document, { selector: 'lost' }), /#lost[\s\S]*part, cut, .*timing/)
  assert.throws(() => parseCompareBatch(document, { selector: 'before' }), /No \{.edit\}/)
  assert.throws(() => parseCompareBatch(one), /Shorten.*target file/)
  const invalid = (from, to) => parseCompareBatch(document.replace(from, to))
  assert.throws(() => invalid('.before', '.now'), /Shorten.*exactly one/)
  assert.throws(() => invalid('### Before', '### Other {.before}\nText\n### Before'), /Shorten.*exactly one/)
  assert.throws(() => invalid('.option', '.now'), /Shorten.*at least one/)
  assert.throws(() => invalid('Drop citation {.option why="Avoids repetition."}', 'Option 1 {.option}'), /Shorten.*why/)
})

test('compareBatchMessage carries option_id and option_ids on single and batch metadata', () => {
  const names = { citations: new Map(), labels: new Map(), macros: {} }
  const single = compareBatchMessage('demo', [{
    title: 'Shorten', file: 'chapter.qmd', line: 5, before: 'Old text.', edited: false, apply: false,
    slot_id: 'slot_1', option_ids: ['opt_1'],
    place: { versions: [], now: 'Old text.', lead: '', tail: '' },
    options: [{ title: 'Shorten', after: 'New text.', why: 'Clearer.' }],
  }], names)
  assert.equal(single.compare.slot_id, 'slot_1')
  assert.equal(single.compare.option_id, 'opt_1')
  assert.equal(single.compare.option_ids, undefined)

  const batch = compareBatchMessage('demo', [
    {
      title: 'One', file: 'chapter.qmd', line: 5, before: 'Old one.', edited: false, apply: false,
      slot_id: 'slot_1', option_ids: ['opt_1a', 'opt_1b'],
      place: { versions: [], now: 'Old one.', lead: '', tail: '' },
      options: [
        { title: 'A', after: 'New one A.', why: 'Reason A.' },
        { title: 'B', after: 'New one B.', why: 'Reason B.' },
      ],
    },
    {
      title: 'Two', file: 'chapter.qmd', line: 12, before: 'Old two.', edited: true, apply: true,
      slot_id: 'slot_2', option_ids: ['opt_2'],
      place: { versions: [], now: 'New two.', lead: '', tail: '' },
      options: [{ title: 'Fix', after: 'New two.', why: 'Fixed typo.' }],
    },
  ], names)
  assert.equal(batch.compare.entries.length, 2)
  assert.equal(batch.compare.entries[0].option_id, 'opt_1a')
  assert.deepEqual(batch.compare.entries[0].option_ids, ['opt_1a', 'opt_1b'])
  assert.equal(batch.compare.entries[1].option_id, 'opt_2')
  assert.equal(batch.compare.entries[1].option_ids, undefined)
})
