import test from 'node:test'
import assert from 'node:assert/strict'
import { isNoteFile, readNoteFile, toBase64, writeNoteFile } from '../file.mjs'
import { idIn, leftOver, outgoing } from '../outgoing.mjs'
import { withMath } from '../fonts.mjs'
import { buildNoteFileParts } from '../parts.mjs'
import { note, own, photo, plot } from './example.mjs'

const parts = withMath(await buildNoteFileParts())
const address = (bytes, type) => `data:${type};base64,${toBase64(new Uint8Array(Buffer.from(bytes)))}`
const pictures = new Map([['beds-by-light.svg', address(plot, 'image/svg+xml')], ['corner.png', address(photo, 'image/png')]])
const sent = outgoing(note, { id: 'k3f9-2mq8', own })
const file = writeNoteFile({ markdown: sent.markdown, pictures, parts })

test('what goes out has what a reader has a use for, and nothing that is only ours', () => {
  const { markdown } = sent
  assert.deepEqual([...sent.pictures], [['beds-by-light.svg', '/docs/garden/figures/Beds%20by%20light.svg?token=abc'], ['corner.png', 'files/corner.png']])
  assert.match(markdown, /^---\ntitle: How many beds to dig\nnote: k3f9-2mq8\n---\n\n# How many beds to dig\n\nWe counted/)
  assert.match(markdown, /1\. Dig two more beds on the north side, as in `north\.md`\./)
  assert.match(markdown, /\[how shade was measured\]\(https:\/\/example\.org\/shade\) first, then \[the start\]\(#next\)/)
  assert.match(markdown, /# <!-- kept: it is code -->/)
  assert.match(markdown, /source\("~\/garden\/count\.R"\)/)
  assert.match(markdown, /The whole list is at \(a page in tlda\)\.\n$/)
  assert.doesNotMatch(file.replace(/base64,[^)"]*/g, ''), /ada\b|Ask Ada|fleet:|ts\.net|9f9f9f|token=|\/docs\/|project=/i)
  assert.deepEqual(leftOver(markdown), [])
  assert.deepEqual(leftOver('Ask fleet:0123abcd on mini.local, in /Users/ada/x.'), ['fleet:0123abcd', 'mini.local', '/Users/ada/x.'])
  assert.equal(idIn(markdown), 'k3f9-2mq8')
})

test('a note comes back out of its file as it went in, with its pictures, whatever an editor did to the line ends', () => {
  assert.ok(isNoteFile(file))
  for (const changed of [file, `\uFEFF${file.replace(/\n/g, '\r\n')}`]) {
    const read = readNoteFile(changed)
    assert.equal(read.markdown, sent.markdown)
    assert.equal(read.start, sent.markdown)
    assert.deepEqual(read.pictures, pictures)
  }
})

test('a note about HTML can have a script in it, and the end of one', () => {
  const markdown = 'Write `<script>` and then\n\n```html\n<script>alert(1)</script>\n<\\/script> <!-- <script> -->\n```\n'
  const made = writeNoteFile({ markdown, parts })
  assert.equal(readNoteFile(made).markdown, markdown)
  assert.equal(made.split(/<\/script/i).length, 5)
})

test('the whole note is at the top, and the file is small', () => {
  assert.ok(file.indexOf('End of the note. -->') < 3500)
  const own = file.length - [...pictures.values()].join('').length
  assert.ok(own < 512 * 1024, `${Math.round(own / 1024)} KB`)
  console.log(`${Math.round(own / 1024)} KB with math, ${Math.round(writeNoteFile({ markdown: 'Hello.\n', parts }).length / 1024)} KB without`)
})

test('a picture that could not be read stops the download', () => {
  assert.throws(() => writeNoteFile({ markdown: sent.markdown, parts }), /The picture beds-by-light\.svg could not be put into the file/)
})
