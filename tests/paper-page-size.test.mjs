import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { dviPaperSize } from '../server/lib/paper-size.mjs'

/** A DVI of these pages, with the pointers that link them. */
function dviOf(pages) {
  const word = n => { const bytes = Buffer.alloc(4); bytes.writeInt32BE(n); return bytes }
  let dvi = Buffer.from([247, 2])
  let last = -1
  for (const page of pages) {
    const at = dvi.length
    dvi = Buffer.concat([dvi, Buffer.from([139]), Buffer.alloc(40), word(last), Buffer.from(page, 'latin1'), Buffer.from([140])])
    last = at
  }
  return Buffer.concat([dvi, Buffer.from([248]), word(last), Buffer.alloc(24), Buffer.from([249]), word(dvi.length), Buffer.from([2, 223, 223, 223, 223])])
}

function sizeOf(...pages) {
  const dir = mkdtempSync(join(tmpdir(), 'paper-size-'))
  try {
    writeFileSync(join(dir, 'main.dvi'), dviOf(pages))
    return dviPaperSize(join(dir, 'main.dvi'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a page is the size the build wrote, unless the document writes its own', () => {
  const a4 = 'papersize=597.50787pt,845.04684pt'
  assert.deepEqual(sizeOf(`\xef\x21${a4}`, 'words'), { width: 597.50787, height: 845.04684 })
  // dvisvgm draws the page at the last size on it.
  assert.deepEqual(sizeOf(`\xef\x21${a4}\xef\x19papersize=400pt,500pt`), { width: 400, height: 500 })
  // A landscape page further on is not the document's size. \x8c\x8b is the end of a page only between pages.
  assert.deepEqual(sizeOf(`\x8c\x8b${a4}`, 'words', '\xef\x21papersize=845.04684pt,597.50787pt', 'words'), { width: 597.50787, height: 845.04684 })
  assert.deepEqual(sizeOf('no size'), { width: 612, height: 792 })
})
