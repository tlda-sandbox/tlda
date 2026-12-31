import test from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { sourceTextDiff } from './source-text-diff.mjs'
import { sourceTextDiffRanges } from './source-text-diff-ranges.mjs'

function apply(text, after, changes) {
  for (const change of [...changes].reverse()) {
    text.delete(change.fromA, change.toA - change.fromA)
    text.insert(change.fromA, after.slice(change.fromB, change.toB))
  }
}

function reconstruct(before, after, changes) {
  let previousA = 0, previousB = 0, result = ''
  for (const c of changes) {
    assert.ok(c.fromA >= previousA && c.toA >= c.fromA && c.toA <= before.length)
    assert.ok(c.fromB >= previousB && c.toB >= c.fromB && c.toB <= after.length)
    assert.equal(before.slice(previousA, c.fromA), after.slice(previousB, c.fromB))
    result += before.slice(previousA, c.fromA) + after.slice(c.fromB, c.toB)
    previousA = c.toA; previousB = c.toB
  }
  assert.equal(result + before.slice(previousA), after)
}

for (const [before, after] of [
  ['', 'first\r\nsecond'], ['first\nsecond\n', ''],
  ['same\r\nno newline', 'same\r\nno newline'],
  ['old 🐈\r\nKeep μ and 🐈 here.\r\nold tail', 'new 🐕\r\nKeep μ and 🐈 here.\r\nnew tail'],
  ['one\n```\n\nrepeat\n```\ntwo\n```\n\nrepeat\n```\n', 'one changed\n```\n\nrepeat\n```\nadded\ntwo\n```\n\nrepeat\n```'],
]) test('character ranges reconstruct exact text across line boundaries', () => {
  reconstruct(before, after, sourceTextDiffRanges(before, after))
})

for (const multiline of [false, true]) test(`worker preserves offline edits in an unchanged ${multiline ? 'line' : 'part of a changed line'}`, async t => {
  const before = 'a'.repeat(800) + (multiline ? '\n' : '') + 'KEEP μ and 🐈 here.' + (multiline ? '\n' : '') + 'b'.repeat(800)
  const after = before.replace(/^a+/, 'x'.repeat(950)).replace(/b+$/, 'y'.repeat(700))
  const server = new Y.Doc(), offline = new Y.Doc()
  t.after(() => { server.destroy(); offline.destroy() })
  const text = server.getText('source')
  text.insert(0, before)
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(server))
  const local = offline.getText('source')
  local.delete(local.toString().indexOf('KEEP '), 5)
  local.insert(local.toString().indexOf('here.'), 'offline ')
  const changes = await sourceTextDiff(before, after)
  reconstruct(before, after, changes)
  server.transact(() => apply(text, after, changes))
  assert.equal(text.toString(), after)
  const vector = Y.encodeStateVector(server)
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(server))
  const expected = after.replace('KEEP ', '').replace('here.', 'offline here.')
  assert.equal(local.toString(), expected)
  Y.applyUpdate(server, Y.encodeStateAsUpdate(offline, vector))
  assert.equal(text.toString(), expected)
})

test('repeated document blocks and unequal line counts keep exact character ranges', async () => {
  const before = Array.from({ length: 300 }, (_, i) => `## Section ${i}\n\n\`\`\`{r}\nx <- ${i}\n\`\`\`\n\nKeep μ 🐈 ${i}.\n`).join('')
  const after = before.replace('Section 0', 'Opening section').replace('x <- 149', 'x <- 149 + 1\ny <- 2').replace('Section 299', 'Closing section')
  reconstruct(before, after, await sourceTextDiff(before, after))
})

test('many distinct lines do not split encoded surrogate pairs', () => {
  const before = Array.from({ length: 70_000 }, (_, i) => `line ${i}\n`).join('')
  const after = before.replace('line 65000\n', 'changed 65000\n').replace('line 69999\n', 'changed last')
  reconstruct(before, after, sourceTextDiffRanges(before, after))
})

test('a worker that exhausts its budget rejects without returning partial changes', async () => {
  await assert.rejects(sourceTextDiff('before', 'after', { timeoutMs: 1 }), /Source text diff exceeded 1 ms; live editor text is retained/)
})

test('large distant replacements complete within the budget and preserve every unchanged line', async () => {
  const before = Array.from({ length: 750 }, (_, i) => `${'a'.repeat(60)}\nKEEP ${i}\n${'b'.repeat(60)}\n`).join('')
  const after = before.replaceAll('a', 'x').replaceAll('b', 'y')
  const changes = await sourceTextDiff(before, after, { timeoutMs: 10_000 })
  reconstruct(before, after, changes)
  for (let i = 0; i < 750; i += 1) {
    const line = `KEEP ${i}\n`, start = before.indexOf(line)
    assert.ok(changes.every(c => c.toA <= start || c.fromA >= start + line.length), `unchanged line ${i} keeps its Yjs items`)
  }
})

test('text rewritten throughout is replaced quickly within a budget, and equal lines and small edits stay exact', () => {
  const words = (seed, n) => Array.from({ length: n }, (_, i) => `w${(i * seed) % 7919}`).join(' ')
  const before = `KEEP the first.\n${Array.from({ length: 900 }, (_, i) => words(i + 3, 60)).join('\n')}\nKEEP the middle.\nOne word here is old.\n`
  const after = `KEEP the first.\n${Array.from({ length: 800 }, (_, i) => words(i + 5000, 60)).join('\n')}\nKEEP the middle.\nOne word here is new.\n`
  const began = performance.now()
  const changes = sourceTextDiffRanges(before, after, { budget: 5_000_000 })
  const took = performance.now() - began
  reconstruct(before, after, changes)
  assert.ok(took < 3000, `took ${Math.round(took)} ms`)
  for (const line of ['KEEP the first.\n', 'KEEP the middle.\n']) {
    const start = before.indexOf(line)
    assert.ok(changes.every(c => c.toA <= start || c.fromA >= start + line.length))
  }
  const small = sourceTextDiffRanges('One word here is old.\n', 'One word here is new.\n', { budget: 5_000_000 })
  assert.deepEqual(small, [{ fromA: 17, toA: 20, fromB: 17, toB: 20 }])
})

test('a text rewritten throughout in the same words is a few changes, not one for every letter in common', () => {
  let last = 7
  const random = n => { last = (last * 1103515245 + 12345) & 0x7fffffff; return Math.floor(last / 0x80000000 * n) }
  const kinds = ['seed', 'bed', 'frost', 'mulch', 'rake', 'shade', 'rain', 'clay', 'loam', 'sprout', 'vine', 'hedge', 'plot', 'soil', 'worm', 'root']
  const lines = tag => Array.from({ length: 900 }, (_, i) => `line${i}${tag} ${Array.from({ length: 45 }, () => kinds[random(16)] + random(90)).join(' ')}.\n\n`).join('')
  const before = `KEEP the first.\n${lines('a')}`, after = `KEEP the first.\n${lines('b')}`
  const changes = sourceTextDiffRanges(before, after)
  reconstruct(before, after, changes)
  assert.ok(changes.length < 5000, `${changes.length} changes`)
  assert.ok(changes[0].fromA >= 'KEEP the first.\n'.length)
})
