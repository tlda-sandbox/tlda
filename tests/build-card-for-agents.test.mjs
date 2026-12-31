import assert from 'node:assert/strict'
import test from 'node:test'
import { chatCardMarkdown } from '../src/fleet/chat-card-markdown.mjs'
import { buildCardMetadata } from '../server/lib/build-timings.mjs'
import { unresolvedReferences } from '../server/lib/build-runner.mjs'

const files = Array.from({ length: 80 }, (_, i) => `sections/part-${i}.tex`)
const documents = [{ name: 'main', pages: 22 }, { name: 'supplement', pages: 1 }]
const read = (event, text) => chatCardMarkdown({ text }, buildCardMetadata(event, { documents }), { brief: true })

test('a clean build is one line: built, pages and the PDF', () => {
  const card = read({ name: 'paper', hash: 'abc1234', summary: '**Preamble**\n  - text: +1 / -1', buildFiles: files, unresolved: [] }, 'Build abc1234 — paper')
  assert.equal(card.markdown, '**🔨 Build `abc1234` — paper** · no errors · pages in the reader: [main](/docs/paper/main.pdf) 22, [supplement](/docs/paper/supplement.pdf) 1')
  assert.equal(card.textIsRedundant, true)
})

test('a failed build gives the error and where it is, and no source list', () => {
  const { markdown } = read({ name: 'paper', buildFailed: 'LaTeX produced 1 error(s)', errors: [{ message: '! Undefined control sequence.', file: '/tmp/build-x/paper/source/sections/part-3.tex', line: 41 }], buildFiles: files }, '❌ Build failed — paper: LaTeX produced 1 error(s)')
  assert.match(markdown, /^\*\*🔨 Build failed — paper\*\*\n/)
  assert.match(markdown, /- sections\/part-3\.tex:41: ! Undefined control sequence\./)
  assert.doesNotMatch(markdown, /part-7|no errors|in the reader/)
})

test('unresolved references are named and stop the card calling itself clean', () => {
  const unresolved = unresolvedReferences([
    { message: "LaTeX Warning: Reference `thm:gone' on page 3 undefined on input line 9." },
    { message: "Package natbib Warning: Citation `nobody2020' on page 1 undefined on input line 4." },
    { message: "LaTeX Warning: Reference `thm:gone' on page 5 undefined on input line 12." },
    { message: 'LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.' },
  ])
  assert.deepEqual(unresolved, ['reference thm:gone', 'citation nobody2020'])
  const { markdown } = read({ name: 'paper', hash: 'abc1234', unresolved })
  assert.doesNotMatch(markdown, /no errors/)
  assert.match(markdown, /question marks: reference thm:gone, citation nobody2020/)
})

test('a card recorded before unresolved references were does not claim there were none', () => {
  const { markdown } = chatCardMarkdown({}, { type: 'build_result', name: 'paper', hash: 'abc1234' }, { brief: true })
  assert.equal(markdown, '**🔨 Build `abc1234` — paper**')
})
