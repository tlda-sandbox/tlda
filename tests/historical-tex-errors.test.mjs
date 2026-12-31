import assert from 'node:assert/strict'
import test from 'node:test'
import { texErrors } from '../server/lib/shadow-repo.mjs'

test('a version that cannot be typeset says what stopped it, and not its whole log', () => {
  const log = String.raw`This is pdfTeX, Version 3.141592653 (preloaded format=latex)
(./paper.tex

! LaTeX Error: File ` + '`beds.tex\' not found.' + String.raw`

Type X to quit or <RETURN> to proceed,
or enter new name. (Default extension: tex)

Enter file name:
! Emergency stop.
<read *>

l.4 \input{beds}
                ^^M
Here is how much of TeX's memory you used:
 35 strings out of 476107
No pages of output.
`
  assert.equal(texErrors(log), "! LaTeX Error: File `beds.tex' not found. (l.4 \\input{beds})")
  assert.equal(texErrors('! Undefined control sequence.\nl.12 \\bedd\n  s\n'), '! Undefined control sequence. (l.12 \\bedd)')
  assert.equal(texErrors('No pages of output.\n'), '')
})
