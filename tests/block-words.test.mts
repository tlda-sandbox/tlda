import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { blockWords } from '../src/htmlSourceAnchors.ts'

const FORMULA = '<span class="katex"><span class="katex-mathml">x^2</span><span class="katex-html">x2</span></span>'

test("a block's words leave out its formulas, and it is read without being copied", () => {
  const { document } = new JSDOM(`<ul><li>The <em>north</em>\n  bed, ${FORMULA} <!-- not this -->wide</li><li><div>and ${FORMULA}${FORMULA}</div>dry</li></ul>`).window
  const list = document.querySelector('ul')!
  Object.assign(list, { cloneNode: () => { throw new Error('copied') } })
  assert.equal(blockWords(list), 'The north bed, wideand dry')
  assert.equal(blockWords(document.querySelector('.katex')!), 'x^2x2', 'asked about a formula itself')
})
