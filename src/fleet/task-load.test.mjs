/**
 * The page opens without waiting for the task list, and a task that changes
 * while the list is still loading ends up as it was last reported.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const task = (id, more = {}) => ({ id, agent: 'fleet:a', status: 'pending', delegated_at: `2026-01-0${id}T00:00:00Z`, ...more })
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }

test('tasks load behind the page', async t => {
  const kept = new Map()
  globalThis.localStorage ??= { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: k => kept.delete(k) }
  globalThis.sessionStorage ??= globalThis.localStorage
  globalThis.window ??= globalThis
  globalThis.location ??= { protocol: 'http:', host: 'x', hostname: 'x', search: '', pathname: '/', origin: 'http://x', href: 'http://x/' }
  globalThis.addEventListener ??= () => {}
  globalThis.removeEventListener ??= () => {}
  globalThis.document ??= { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, hasFocus: () => true }
  globalThis.__TLDA_CONFIG__ = { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' } }
  let socket
  const sent = []
  const previous = globalThis.WebSocket
  globalThis.WebSocket = class {
    static OPEN = 1
    constructor() { this.readyState = 0; socket = this }
    send(raw) { sent.push(JSON.parse(raw)) }
    close() { this.readyState = 3 }
  }
  // The connection keeps heartbeat timers that would hold the process open.
  t.after(() => { globalThis.WebSocket = previous; setImmediate(() => process.exit(process.exitCode || 0)) })

  const fleet = await import('./fleet-data.mjs')
  const requests = type => sent.filter(m => m.type === type)
  const reply = (request, result) => socket.onmessage({ data: JSON.stringify({ id: request.id, result }) })
  const delta = task_delta => socket.onmessage({ data: JSON.stringify({ event: 'agents-delta', data: { changed: [], removed: [], task_delta } }) })
  const shown = () => fleet.getTasks().map(x => `${x.id}:${x.status}`)

  let opened = false
  const init = fleet.init().then(() => { opened = true })
  socket.readyState = 1
  socket.onopen()
  await settle()
  reply(requests('agents-page')[0], { agents: [] })
  await settle()
  assert.equal(opened, true, 'the page is open while the task list is still unanswered')
  await init
  assert.equal(requests('tasks-page').length, 1)
  assert.equal(fleet.taskPagePending(), true)
  assert.equal(requests('tasks-page')[0].withoutAgentBriefs, true)

  // Page one is read; then 3 finishes, 2 starts and 5 is new; then page two arrives.
  reply(requests('tasks-page')[0], { tasks: [task(4), task(3)], nextCursor: 'next' })
  await settle()
  delta({ changed: [task(2, { status: 'working' }), task(5)], removed: [3], overflow: false })
  assert.deepEqual(shown(), ['5:pending', '2:working'], 'changes show before the list has loaded')
  assert.equal(fleet.taskPagePending(), true)
  reply(requests('tasks-page')[1], { tasks: [task(2), task(1)], nextCursor: null })
  await settle()
  assert.deepEqual(shown(), ['5:pending', '4:pending', '2:working', '1:pending'])
  assert.equal(fleet.taskPagePending(), false)

  // Two overflows. The older load answers last and must not replace the newer.
  delta({ changed: [], removed: [], overflow: true })
  delta({ changed: [], removed: [], overflow: true })
  await settle()
  const [older, newer] = requests('tasks-page').slice(2)
  reply(newer, { tasks: [task(5)], nextCursor: null })
  await settle()
  reply(older, { tasks: [task(5), task(4)], nextCursor: null })
  await settle()
  assert.deepEqual(shown(), ['5:pending'])
})
