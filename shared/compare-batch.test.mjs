import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCompareBatch } from './compare-batch.mjs'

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
