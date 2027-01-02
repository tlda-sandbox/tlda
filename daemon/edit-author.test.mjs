import test from 'node:test'
import assert from 'node:assert/strict'
import { createEditAuthorLookup } from './edit-author.mjs'

const NO_ANSWER = { unknown: 'no-answer-from-daemon' }
function lookup(ask) {
  const lines = []
  return { lines, who: createEditAuthorLookup({ ask, waitMs: 80, log: { warn: line => lines.push(line) } }) }
}

test('an answer in time is the answer, and nobody is not the same as no answer', async () => {
  const { who, lines } = lookup(({ project }) => project === 'a' ? { actor: 'x' } : { unknown: 'no-observed-edit' })
  assert.deepEqual(await who({ project: 'a' }), { actor: 'x' })
  assert.deepEqual(await who({ project: 'b' }), { unknown: 'no-observed-edit' })
  assert.deepEqual(lines, [])
})

test('only the first question waits; the next ones wait again once it has been answered', async () => {
  const asked = []
  const { who, lines } = lookup(() => new Promise(resolve => asked.push(resolve)))
  const timed = async () => { const at = performance.now(); const result = await who({ project: 'a' }); return [result, performance.now() - at] }
  const [first, firstMs] = await timed()
  assert.deepEqual(first, NO_ANSWER)
  assert.ok(firstMs >= 75, `${firstMs}`)
  const [second, secondMs] = await timed()
  assert.deepEqual(second, NO_ANSWER)
  assert.ok(secondMs < 40, `${secondMs}`)
  assert.equal(asked.length, 1)
  assert.equal(lines.length, 2)
  asked[0]({ actor: 'late' })
  await new Promise(resolve => setImmediate(resolve))
  const third = who({ project: 'a' })
  await new Promise(resolve => setImmediate(resolve))
  asked[1]({ actor: 'x' })
  assert.deepEqual(await third, { actor: 'x' })
})

test('when the process that knows has gone, the save goes out; any other failure is reported', async () => {
  const gone = lookup(async () => { throw Object.assign(new Error('has exited'), { code: 'ERR_PROCESS_GONE' }) })
  assert.deepEqual(await gone.who({ project: 'a' }), NO_ANSWER)
  assert.match(gone.lines[0], /has exited/)
  await assert.rejects(lookup(() => { throw new Error('broken record') }).who({ project: 'a' }), /broken record/)
})

test('a question that fails after its time does not stop later ones from waiting', async () => {
  let fail
  let answers = () => new Promise((_, reject) => { fail = reject })
  const { who } = lookup(() => answers())
  assert.deepEqual(await who({ project: 'a' }), NO_ANSWER)
  fail(Object.assign(new Error('has exited'), { code: 'ERR_PROCESS_GONE' }))
  await new Promise(resolve => setImmediate(resolve))
  answers = () => ({ actor: 'x' })
  assert.deepEqual(await who({ project: 'a' }), { actor: 'x' })
})

test('the questions of one save share its time; the next save has its own', async () => {
  const asked = []
  const { who } = lookup(({ members, ...request }) => {
    assert.equal('save' in request, false, 'it does not go to the other process')
    asked.push(members)
    return new Promise(resolve => setTimeout(resolve, 60, { actor: members }))
  })
  const save = {}
  const startedAt = performance.now()
  assert.deepEqual(await who({ project: 'a', save, members: 'first' }), { actor: 'first' })
  assert.deepEqual(await who({ project: 'a', save, members: 'second' }), NO_ANSWER)
  const took = performance.now() - startedAt
  assert.ok(took < 100, `${took}`)
  // The late answer does not give this save more time.
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.deepEqual(await who({ project: 'a', save, members: 'third' }), NO_ANSWER)
  assert.deepEqual(asked, ['first', 'second'])
  assert.deepEqual(await who({ project: 'a', save: {}, members: 'fourth' }), { actor: 'fourth' })
})
