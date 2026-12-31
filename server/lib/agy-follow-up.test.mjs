import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgyFollowUp, FOLLOW_UP_DELAYS_MS } from './agy-follow-up.mjs'

const A = 'fleet:gemini', busy = { state: 'refused', code: 'conversation-busy', reason: 'busy' }
function fixture({ answers = [], target } = {}) {
  let clock = 0
  const timers = [], starts = [], told = [], unread = new Set()
  const follow = createAgyFollowUp({
    route: async () => target === undefined ? { resume: { conversationId: 'c' }, problem: null } : target,
    fleetStore: { isUnreadPending: async id => unread.has(id), getAgent: async () => ({ friendly_name: 'proof-reader' }), getEventById: async id => id === 99 ? { id, from: 'fleet:tlda', task_id: 'task-7' } : { id, from: `fleet:sender${id}` },
      getTask: async id => ({ id, delegated_by: 'fleet:boss' }) },
    startAgy: async params => { starts.push({ at: clock / 60_000, ...params }); const answer = answers.shift() ?? busy; if (answer instanceof Error) throw answer; return answer },
    tell: async (to, text) => told.push({ to, text }), now: () => clock, log: () => {},
    setTimer: (fn, delay) => { timers.push({ at: clock + delay, fn }) },
  })
  const settle = () => new Promise(done => setTimeout(done, 1))
  // Runs due timers in order until `minutes` have passed.
  async function pass(minutes) {
    const end = clock + minutes * 60_000
    for (;;) {
      timers.sort((x, y) => x.at - y.at)
      if (!timers.length || timers[0].at > end) break
      const next = timers.shift(); clock = next.at; next.fn(); await settle()
    }
    clock = end
  }
  return { follow, unread, starts, told, timers, pass, mail: id => { unread.add(id); follow(A, id) } }
}

test('nothing is retried once the mail is read', async () => {
  const f = fixture()
  f.mail(1); f.unread.delete(1)
  await f.pass(120)
  assert.deepEqual([f.starts.length, f.told.length, f.timers.length], [0, 0, 0])
})

test('a busy agent is asked again at growing intervals, never without the idle condition, until it reads', async () => {
  const f = fixture()
  f.mail(1)
  await f.pass(16)
  assert.deepEqual(f.starts.map(start => start.at), [1, 3, 7, 15])
  assert.ok(f.starts.every(start => start.onlyIfIdle === true && start.conversationId === 'c'))
  f.unread.delete(1)
  await f.pass(120)
  assert.equal(f.starts.length, 4)
  assert.equal(f.told.length, 0)
})

test('several waiting messages ask for one turn, not one each', async () => {
  const f = fixture()
  f.mail(1); f.mail(2); f.mail(3)
  await f.pass(1)
  assert.equal(f.starts.length, 1)
  assert.equal(f.timers.length, 1)
})

test('after an hour unread, the sender is told once and it stops', async () => {
  const f = fixture()
  f.mail(1)
  await f.pass(200)
  assert.equal(f.told.length, 1)
  assert.equal(f.told[0].to, 'fleet:sender1')
  assert.match(f.told[0].text, /`proof-reader` has not read your message #1.*an hour; the last try: busy.*still in its inbox/)
  assert.ok(f.starts.length <= FOLLOW_UP_DELAYS_MS.length + 3, `${f.starts.length} turns`)
  assert.equal(f.timers.length, 0)
})

test('a refusal that will not pass by itself is told at once; an uncertain start is checked again', async () => {
  const f = fixture({ answers: [{ state: 'unknown', reason: 'unconfirmed' }, { state: 'refused', code: 'account-signed-out', reason: 'signed out' }] })
  f.mail(1)
  await f.pass(30)
  assert.equal(f.starts.length, 2)
  assert.match(f.told[0].text, /cannot be woken: signed out/)
  const gone = fixture({ target: null })
  gone.mail(2)
  await gone.pass(5)
  assert.equal(gone.starts.length, 0)
  assert.match(gone.told[0].text, /no longer routed/)
})

test('an error in one check does not end the following', async () => {
  const f = fixture({ answers: [new Error('socket')] })
  f.mail(1)
  await f.pass(4)
  assert.equal(f.starts.length, 2)
})

test('an unread task update is told to whoever gave the task, not to tlda', async () => {
  const f = fixture()
  f.mail(99)
  await f.pass(90)
  assert.deepEqual(f.told.map(({ to }) => to), ['fleet:boss'])
  assert.match(f.told[0].text, /has not read the update to task task-7/)
})
