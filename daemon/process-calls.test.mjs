import test from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createCallLink } from './process-calls.mjs'

// Two ends over a channel that copies and delivers later, as a process channel does.
function ends(left = {}, right = {}) {
  const a = createCallLink({ post: message => { const copy = structuredClone(message); setImmediate(() => b.receive(copy)) }, operations: left, name: 'right' })
  const b = createCallLink({ post: message => { const copy = structuredClone(message); setImmediate(() => a.receive(copy)) }, operations: right, name: 'left' })
  return { a, b }
}

test('calls, results and errors arrive as they were made', async () => {
  const { a } = ends({}, {
    add: (x, y) => x + y,
    echo: async value => value,
    nothing: () => undefined,
    fail: () => { throw Object.assign(new TypeError('no such folder'), { code: 'ERR_SOURCE_DIR_MISSING', status: 404, conflicted: ['a.tex'] }) },
  })
  assert.equal(await a.call('add', 2, 3), 5)
  const value = { list: [1, { deep: null }], bytes: Buffer.from('é'), map: new Map([['a', 1]]), when: new Date(5) }
  const back = await a.call('echo', value)
  assert.deepEqual({ ...back, bytes: Buffer.from(back.bytes) }, value)
  assert.equal(await a.call('nothing'), undefined)
  const error = await a.call('fail').catch(e => e)
  assert.deepEqual([error.name, error.message, error.code, error.status, error.conflicted], ['TypeError', 'no such folder', 'ERR_SOURCE_DIR_MISSING', 404, ['a.tex']])
  await assert.rejects(a.call('unknown'), /no operation named unknown/)
  await assert.rejects(a.call('echo', Symbol('x')), error => error.outcomeUnknown === false)
  assert.equal(a.underWay, 0)
})

test('a function argument works until its call has ended; a returned one works once', async () => {
  let kept
  const { a } = ends({}, {
    read: async (names, readContent) => { kept = readContent; return Promise.all(names.map(readContent)) },
    credit: () => ({ actor: 'x', consume: revision => `settled ${revision}` }),
  })
  assert.deepEqual(await a.call('read', ['a', 'b'], async name => `${name}!`), ['a!', 'b!'])
  await assert.rejects(kept('late'), /call that has ended/)
  const { actor, consume } = await a.call('credit')
  assert.equal(actor, 'x')
  assert.equal(await consume('r1'), 'settled r1')
  await assert.rejects(consume('r1'), /call that has ended/)
})

test('an operation that holds a lock can have the other side call back into it', async () => {
  const held = new AsyncLocalStorage()
  let locked = Promise.resolve()
  const order = []
  const withLock = operation => {
    if (held.getStore()) return operation()
    const turn = locked.then(() => held.run(true, operation))
    locked = turn.catch(() => {})
    return turn
  }
  const { a } = ends({}, {
    interactive: operation => withLock(async () => { order.push('in'); const result = await operation('p'); order.push('out'); return result }),
    submit: name => withLock(async () => { order.push(`submit ${name}`); return name.toUpperCase() }),
  })
  const own = new AsyncLocalStorage()
  const seen = []
  const nested = own.run('caller', () => a.call('interactive', async project => {
    seen.push(own.getStore())
    return own.run('deeper', () => a.call('submit', project))
  }))
  const other = a.call('submit', 'q')
  assert.equal(await nested, 'P')
  assert.equal(await other, 'Q')
  assert.deepEqual(seen, ['caller'], 'the function ran where it was made')
  assert.deepEqual(order, ['in', 'submit p', 'out', 'submit q'], 'the nested call did not wait for the lock, an unrelated one did')
})

test('when the channel ends, a call under way is unknown, a later one was not sent, and a late answer changes nothing', async () => {
  let finish, calls = 0
  const { a, b } = ends({}, { slow: () => { calls++; return new Promise(resolve => { finish = resolve }) } })
  const running = a.call('slow')
  await new Promise(resolve => setTimeout(resolve, 20))
  a.end('has exited (code 1)')
  const error = await running.catch(e => e)
  assert.equal(error.code, 'ERR_PROCESS_GONE')
  assert.equal(error.outcomeUnknown, true)
  assert.match(error.message, /has exited \(code 1\).*unknown, and it was not repeated/)
  const later = await a.call('slow').catch(e => e)
  assert.deepEqual([later.code, later.outcomeUnknown], ['ERR_PROCESS_GONE', false])
  finish('late')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls, 1)
  // A new link to a new process shares no numbers with answers to the old one.
  assert.equal(a.underWay, 0)
  b.end()
})

test('what still runs for a process that has gone is nobody\'s call to the next one', async () => {
  const where = new AsyncLocalStorage()
  const operations = {
    hold: run => where.run('held', () => run()),
    where: () => where.getStore() || 'nowhere',
  }
  const first = ends({}, operations).a
  const second = ends({}, operations).a
  let asked
  const answered = new Promise(resolve => { asked = resolve })
  // The same numbers on both: what runs for the first must not count as the
  // second's call of that number.
  let release
  const other = second.call('hold', () => new Promise(resolve => { release = resolve }))
  const gone = first.call('hold', async () => { first.end('has exited'); asked(await second.call('where')) }).catch(error => error)
  assert.equal(await answered, 'nowhere')
  assert.equal((await gone).code, 'ERR_PROCESS_GONE')
  release()
  await other
})

setFlagsFromString('--expose-gc')
const gc = runInNewContext('gc')

test('a returned function is kept until it has been called or nobody can call it any more', async () => {
  const settled = []
  const { a, b } = ends({}, { credit: name => ({ actor: name, consume: revision => settled.push([name, revision]) }) })
  const late = []
  const save = async () => {
    await a.call('credit', 'body only')
    const { consume } = await a.call('credit', 'admitted')
    late.push(Promise.race([a.call('credit', 'late'), Promise.resolve()]))
    return consume
  }
  const consume = await save()
  await Promise.all(late)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(b.lent, 3)
  for (let i = 0; i < 50 && b.lent > 1; i++) { gc(); await new Promise(resolve => setTimeout(resolve, 10)) }
  assert.equal(b.lent, 1, 'the one that can still be called')
  assert.deepEqual(settled, [], 'letting go settles nothing')
  await consume('r1')
  assert.equal(b.lent, 0)
  assert.deepEqual(settled, [['admitted', 'r1']])
  assert.equal(a.lent, 0)
})
