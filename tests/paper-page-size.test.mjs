import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { dviPaperSize } from '../server/lib/paper-size.mjs'

function sizeOf(dvi) {
  const dir = mkdtempSync(join(tmpdir(), 'paper-size-'))
  try {
    writeFileSync(join(dir, 'main.dvi'), dvi, 'latin1')
    return dviPaperSize(join(dir, 'main.dvi'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a page is the size the build wrote, unless the document writes its own', () => {
  const a4 = 'papersize=597.50787pt,845.04684pt'
  assert.deepEqual(sizeOf(`\xef\x21${a4}\x8c`), { width: 597.50787, height: 845.04684 })
  // dvisvgm draws the page at the last size on it.
  assert.deepEqual(sizeOf(`\xef\x21${a4}\xef\x19papersize=400pt,500pt\x8c`), { width: 400, height: 500 })
  assert.deepEqual(sizeOf('no size'), { width: 612, height: 792 })
})
