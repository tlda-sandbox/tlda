import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { quartoItems } from '../../shared/quarto-items.mjs'
import { writePaperLean } from './paper-lean.mjs'

const page = String.raw`---
title: Beds
---

Half shade is best. [More beds never hurt [(Why)](#why)]{#clm-more}, and that's all.

::: {#thm-sum}
## Sums
We have $[0,1]$ beds:
$$
x \le r
$$
always.
:::

Suppose we water. [With $D$ the larger of the two [(Why)](#why),
$$
t \le D.
$$]{#clm-water}
So we do. In code, ${'`'}[x]{#clm-code}${'`'} is nothing.

[Nobody has looked at this]{#clm-new}.
`
const lean = String.raw`import Beds

-- ---- \ref{clm-more} ----
-- > More beds never hurt.
theorem more (n : ℕ) : n ≤ n + 1 := Nat.le_succ n

-- ---- \ref{thm-sum} ----
-- > We have $[0,1]$ beds:
-- > $$
-- > x \le r
-- > $$
-- > always.
theorem sum (x : ℕ) : x ≤ x := le_refl x

-- ---- \ref{clm-water} ----
-- > Water the beds. With $D$ the larger of the two amounts, $$ t \le D. $$
-- page: With $D$ the larger of the two,
-- page: $$ t \le D. $$
theorem water (t : ℕ) : t ≤ t := le_refl t
`
const name = { 'clm-more': 'more', 'thm-sum': 'sum', 'clm-water': 'water' }
const record = JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.0.0', file: 'checks/beds/Statements.lean', sha256: createHash('sha256').update(lean).digest('hex'), checkedAt: '2027-01-02T00:00:00.000Z', ok: true,
  endpoints: Object.entries(name).map(([label, name]) => ({ label, name, statement: 'True', axioms: [], sorry: false })) })

async function column(t, { text = page, checked = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-lean-')), same = 'a'.repeat(40)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = { 'beds/beds.qmd': text, 'checks/beds/Statements.lean': lean, ...(checked ? { 'checks/beds/Statements.lean.lean-check.json': record } : {}) }
  for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content) }
  mkdirSync(join(dir, 'output'))
  await writePaperLean({ name: 'beds', srcDir: dir, outDir: join(dir, 'output'), mainFiles: ['beds/beds.qmd'], sourceRevision: same, readingInput: same, readAcceptedReadings: async paths => new Set(paths.filter(path => existsSync(join(dir, path)))) })
  const list = JSON.parse(readFileSync(join(dir, 'output/beds-paper-lean-sections.json'), 'utf8'))
  return { list, of: id => readFileSync(join(dir, 'output', list.find(({ anchor }) => anchor === id).file), 'utf8').replace(/<style>[\s\S]*?<\/style>/g, '') }
}

test('the statements of a Quarto page are found by their IDs, with their words', () => {
  const { items } = quartoItems({ target: 'beds', root: 'beds.qmd', read: () => page })
  assert.deepEqual(items.map(({ label, kind, words }) => [label, kind, words]), [
    ['clm-more', 'claim', 'More beds never hurt'],
    ['thm-sum', 'claim', 'We have $[0,1]$ beds:$$x \\le r$$always.'],
    ['clm-water', 'claim', 'With $D$ the larger of the two,$$t \\le D.$$'],
    ['clm-new', 'claim', 'Nobody has looked at this'],
  ])
})

test('each statement has a section of its own, in the order of the page', async t => {
  const { list, of } = await column(t)
  assert.deepEqual(list.filter(({ anchor }) => anchor).map(({ target, page, anchor }) => [target, page, anchor]), ['clm-more', 'thm-sum', 'clm-water', 'clm-new'].map(id => ['beds', null, id]))
  for (const id of ['clm-more', 'thm-sum', 'clm-water']) { assert.match(of(id), /✓ checked/, id); assert.doesNotMatch(of(id), /⚠/, id) }
  // The words, then one line with the theorem and its check, and no title made out of the ID.
  assert.match(of('clm-more'), /More beds never hurt\n\n<\/div>\n\n### <span [^>]*data-lean-label="clm-more"[^>]*><\/span>\*\*✓ checked\*\* · \*\*more\*\* · theorem/)
  assert.match(of('clm-water'), /Water the beds\. With \$D\$ the larger of the two amounts,\n\n\$\$\nt \\le D\.\n\$\$\n/)
  assert.match(of('clm-new'), /Nobody has looked at this[\s\S]*not checked here yet/)
})

test('a claim that was changed doesn’t go on looking checked', async t => {
  const { of } = await column(t, { text: page.replace('More beds never hurt', 'More beds always help') })
  assert.match(of('clm-more'), /✓ Lean checked[\s\S]*⚠/)
  assert.match(of('clm-water'), /✓ checked/)
  // Each of these leaves all the words that the Lean quotes, and says something else.
  for (const [from, to] of [['[More beds never hurt', '[It is false that more beds never hurt'], ['More beds never hurt', 'More beds never hurt, only for $n=1$,'], ['[More beds', '[On Mondays more beds']]) {
    assert.match((await column(t, { text: page.replace(from, to) })).of('clm-more'), /⚠/, to)
  }
  assert.match((await column(t, { text: page.replace('$[0,1]$', '$(0,1)$') })).of('thm-sum'), /⚠/)
  const other = await column(t, { text: page.replace('larger of the two [', 'smaller of the two [') })
  assert.match(other.of('clm-water'), /⚠[\s\S]*Lean quoted[\s\S]*larger of the two,[\s\S]*smaller of the two/)
})

test('without a record a claim says that it isn’t checked, and nothing else', async t => {
  const { of } = await column(t, { checked: false })
  assert.match(of('clm-more'), /not checked here yet/)
  assert.doesNotMatch(of('clm-more'), /theorem|✓/)
})
