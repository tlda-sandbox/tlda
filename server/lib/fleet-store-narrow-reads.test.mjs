// The store runs one call at a time, so a read that goes through every agent or
// all of one agent's mail holds up every call behind it. These reads take only
// what they answer with: the plan is checked as well as the answer, because on
// a small store a full scan gives the same answer just as fast.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseFilter } from '../../shared/fleet-labels.mjs'
import { FleetStore } from './fleet-store.mjs'
import { readFleetRoster } from './fleet-roster-page.mjs'

function open(t) {
  const dir = mkdtempSync(join(tmpdir(), 'narrow-reads-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const agent = store.db.prepare('INSERT INTO agents (id, friendly_name, labels, registered_at, last_seen, dead, human, metadata) VALUES (?,?,?,?,?,?,?,?)')
  const add = (id, { name = id.slice(6), labels = [], dead = 0, human = 0, metadata = {} } = {}) =>
    agent.run(id, name, JSON.stringify(labels), '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', dead, human, JSON.stringify(metadata))
  const event = store.db.prepare('INSERT INTO events (type, timestamp, from_id, text, agent_id) VALUES (?,?,?,?,?)')
  const recipient = store.db.prepare('INSERT INTO recipients VALUES (?,?,?,?)')
  let tick = 0
  const send = (type, from, to = [], { read = 0, at = `2026-01-03T00:00:00.${String(++tick).padStart(6, '0')}Z` } = {}) => {
    const id = Number(event.run(type, at, from, type, null).lastInsertRowid)
    for (const who of to) recipient.run(id, who, at, read)
    return id
  }
  // Every statement a call prepares, with its plan.
  const plans = (fn, seen = []) => {
    const prepare = store.db.prepare
    store.db.prepare = sql => { seen.push(sql); return prepare(sql) }
    try { fn() } finally { store.db.prepare = prepare }
    return seen.map(sql => planOf(sql)).join('\n')
  }
  const planOf = sql => {
    const names = [...sql.matchAll(/@(\w+)/g)].map(m => m[1])
    const args = names.length ? [Object.fromEntries(names.map(n => [n, 'x']))] : Array((sql.match(/\?/g) || []).length).fill('1')
    return store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail).join('\n')
  }
  return { store, add, send, plans, planOf }
}

// Reading rows of `agents` other than by key or by an index made for the
// question: the table itself, or every row of one `dead`.
const READS_WHOLE_AGENTS = /SCAN agents(?! USING)|agents USING INDEX idx_agents_alive/

test('naming the people in a page of chat reads those agents only', t => {
  const { store, add, planOf } = open(t)
  add('fleet:a'); add('fleet:b'); add('fleet:owner', { name: 'owner', human: 1 })
  assert.doesNotMatch(planOf(store._getAgentNames.source), /SCAN agents/)
  const [row, web] = store.resolveChatRows([
    { id: 1, type: 'chat', from: 'fleet:a', recipients: ['fleet:b', 'fleet:gone-long-ago'] },
    { id: 2, type: 'chat', from: 'web', recipients: ['fleet:a'] },
  ], { serverOwnerId: 'fleet:owner' })
  assert.deepEqual([row.fromLabel, row.toLabels], ['a', ['b', 'fleet:go']])
  assert.equal(web.fromLabel, 'owner')
})

test('a message to a name, an id or a label finds the same agents without reading every living one', t => {
  const { store, add, plans } = open(t)
  add('fleet:a', { labels: ['reviewers'] }); add('fleet:b', { labels: ['reviewers', 'say "hi"'] })
  add('fleet:dead', { labels: ['reviewers'], dead: 1 }); add('fleet:shell', { labels: ['reviewers'], metadata: { shell: 1 } })
  const to = filter => store.resolveChatRecipients(parseFilter(filter)).sort()
  assert.deepEqual(to('reviewers'), ['fleet:a', 'fleet:b'])
  assert.deepEqual(to('a'), ['fleet:a'])
  assert.deepEqual(to('fleet:b'), ['fleet:b'])
  assert.doesNotMatch(plans(() => { store._resolvedSetCache?.clear?.(); store.resolveChatRecipients(parseFilter('reviewers & !b')) }), READS_WHOLE_AGENTS)
})

test('a label in a search selects its holders, living and dead, whatever characters it has', t => {
  const { store, add, plans } = open(t)
  add('fleet:a', { labels: ['Reviewers'] }); add('fleet:b', { labels: ['say "hi"', 'back\\slash', 'naïve'], dead: 1 }); add('fleet:c', { labels: ['reviewers-2'] })
  const ids = q => store.resolveAgentSelector({ fragment: q })
  assert.deepEqual(ids('reviewers'), ['fleet:a'], 'case folds; a longer label is not a match')
  assert.deepEqual(ids('say "hi"'), ['fleet:b'])
  assert.deepEqual(ids('back\\slash'), ['fleet:b'])
  assert.deepEqual(ids('naïve'), ['fleet:b'])
  assert.match(plans(() => ids('reviewers')), /SCAN agents USING COVERING INDEX idx_agents_labels/)
})

test('an ordinary name search does not lowercase every label list and retains exact, ordered spans', t => {
  const { store, add, plans } = open(t)
  const long = 'z'.repeat(50_000)
  add('fleet:c', { labels: ['Team', 'a_b', 'a%b', long] })
  add('fleet:b', { labels: ['team-2', 'axb'] })
  add('fleet:a', { labels: ['TEAM'], dead: 1 })
  add('fleet:d', { name: 'team' })
  const seen = []
  const plan = plans(() => {
    assert.deepEqual(store.resolveAgentSpans('TEAM'), [
      { id: 'fleet:a', from_ts: null, to_ts: null, byLabel: true },
      { id: 'fleet:c', from_ts: null, to_ts: null, byLabel: true },
      { id: 'fleet:d', from_ts: '2026-01-01T00:00:00Z', to_ts: null },
    ])
  }, seen)
  assert.match(plan, /SCAN agents USING COVERING INDEX idx_agents_labels/)
  assert.doesNotMatch(seen.join('\n'), /lower\(labels\)/i)
  for (const label of ['a_b', 'a%b', long]) assert.deepEqual(store.resolveAgentSelector(label), ['fleet:c'])
})

test('a daemon lookup reads the joined routes of living agents once, in roster order', t => {
  const { store, add, planOf } = open(t)
  for (const id of ['b', 'dead', 'elsewhere', 'a', 'no-route']) {
    add('fleet:' + id, { dead: Number(id === 'dead') })
    if (id !== 'no-route') store.setAgentDaemonRoute('fleet:' + id, id === 'elsewhere' ? 'other:test' : 'here:test')
  }
  const expected = ['fleet:b', 'fleet:a'].map(id => store.getAgent(id))
  store.takeStatementTotals()
  const rows = store.getAgentsByDaemonKey('here:test')
  assert.deepEqual(rows, expected)
  assert.equal(store.takeStatementTotals().statements, 1)
  assert.doesNotMatch(planOf(store._getAgentsByDaemonKey.source), /SCAN (agent_daemon_routes|route)/)
  assert.deepEqual(store.getAgentsByDaemonKey('absent:test'), [])
  store.takeStatementTotals()
  const batch = store.getAgentsByIds(['fleet:a', 'fleet:b', 'fleet:no-route'])
  assert.equal(store.takeStatementTotals().statements, 1)
  assert.deepEqual(batch.map(row => [row.id, row.route_present, row.route_daemon_key]), [
    ['fleet:a', true, 'here:test'], ['fleet:b', true, 'here:test'], ['fleet:no-route', false, null],
  ])
})

test('people and free names have their own indexes, and never-logged-in agents are not read again', t => {
  const { store, add, plans, planOf } = open(t)
  add('fleet:p', { human: 1 }); add('fleet:q', { human: 1, dead: 1 }); add('fleet:a'); add('fleet:s', { metadata: { shell: 1 } })
  assert.deepEqual(store.liveHumans(), [{ id: 'fleet:p', friendly_name: 'p' }])
  assert.deepEqual(store.getPendingShellAgents().map(a => a.id), ['fleet:s'])
  assert.match(planOf(store._liveHumans.source), /COVERING INDEX idx_agents_people/)
  // The registry has the living agents already; nothing is read again.
  assert.equal(plans(() => store.getPendingShellAgents()), '')
  const read = store._getAliveAgents.all
  store._getAliveAgents.all = () => assert.fail('the living agents were read again')
  try {
    store.upsertAgent({ ...store.getAgent('fleet:s'), metadata: { shell: null } })
    assert.deepEqual(store.getPendingShellAgents(), [], 'an agent that logs in leaves the list')
  } finally { store._getAliveAgents.all = read }
  assert.doesNotMatch(plans(() => store.allocateFreshFriendlyName('new-name')), READS_WHOLE_AGENTS)
})

test('an agents list with no filter counts the never-logged-in agents without sending them; a filter still finds one', async t => {
  const { store, add } = open(t)
  add('fleet:a'); add('fleet:s1', { metadata: { shell: 1 } }); add('fleet:s2', { metadata: { shell: 1 } })
  const sent = []
  const snapshot = store.getFleetTableSnapshot.bind(store)
  store.getFleetTableSnapshot = options => { const result = snapshot(options); sent.push(result.pendingShells.length); return result }
  const plain = await readFleetRoster(store, {})
  assert.deepEqual([plain.totals.pending, plain.agents.map(a => a.id)], [2, ['fleet:a']])
  const menu = await readFleetRoster(store, { options: '1' })
  assert.deepEqual([menu.filterOptions.names, menu.totals.pending], [['a'], 2], 'nobody filters to an agent that never logged in')
  const found = await readFleetRoster(store, { filter: 's2' })
  assert.deepEqual(sent, [0, 0, 2])
  assert.deepEqual([found.agents.map(a => a.id), found.totals.pending], [['fleet:s2'], 2])
})

test('last human contact checks the recipients of each sent event and preserves group and timestamp ties', t => {
  const { store, send, plans } = open(t)
  const humans = ['fleet:b', 'fleet:a', ...Array.from({ length: 3000 }, (_, i) => `fleet:person-${i}`)]
  const latest = () => store.resolveMostRecentSpokenHuman('fleet:agent', humans)
  const check = expected => {
    const actual = latest()
    // Run the same lookup with the previous recipient predicate.
    const prepare = store.db.prepare
    store.db.prepare = sql => prepare(sql.replace('+r.agent_id IN', 'r.agent_id IN'))
    try { assert.equal(actual, latest()) } finally { store.db.prepare = prepare }
    assert.equal(actual, expected)
  }

  const at = '2026-01-03T00:00:00Z'
  send('chat', 'fleet:agent', ['fleet:peer'], { at })
  check(null)
  send('chat', 'fleet:agent', ['fleet:peer', 'fleet:b', 'fleet:a'], { at })
  check('fleet:a')
  send('delegate', 'fleet:b', ['fleet:agent'], { at })
  check('fleet:b')
  send('report', 'fleet:agent', ['fleet:a'], { at })
  send('activity', 'fleet:agent', ['fleet:b'], { at })
  check('fleet:a')
  assert.match(plans(latest), /SEARCH r USING COVERING INDEX \S+ \(event_id=\?\)/)
})

test('unread mail is counted and paged from the unread rows alone', t => {
  const { store, add, send, planOf } = open(t)
  add('fleet:a'); add('fleet:b')
  for (let i = 0; i < 5; i++) send('chat', 'fleet:b', ['fleet:a'], { read: i < 3 ? 1 : 0, at: `2026-01-0${i + 1}T00:00:00Z` })
  assert.equal(store.getInboxDeliveryCount('fleet:a', { since: '2026-01-05T00:00:00Z' }), 1)
  assert.equal(store.getInboxDeliveryCount('fleet:a'), 2)
  for (const statement of [store._getInboxDeliveryCountSince, store._getInboxDeliveriesLimited, store._getInboxDeliveriesRecentLimited, store._getNewestUnreadAt]) {
    assert.match(planOf(statement.source), /idx_recipients_unread_agent_ts/)
  }
})

test('a delegate retried by its operation id finds its task by index', t => {
  const { store, plans } = open(t)
  assert.match(plans(() => store.getDelegateOperationResult('op-1')), /tasks USING INDEX idx_tasks_operation_id/)
})

test('a page of an agent\'s events goes back only as far as it needs, and misses nothing', t => {
  const { store, add, send } = open(t)
  add('fleet:a'); add('fleet:b')
  const wanted = []
  // Mostly activity, with rare chats sent and received, some at equal times.
  for (let i = 0; i < 3000; i++) {
    if (i % 200 === 0) wanted.push(send('chat', 'fleet:a', ['fleet:b'], { at: '2026-01-03T00:00:00Z' }))
    else if (i % 300 === 7) wanted.push(send('chat', 'fleet:b', ['fleet:a']))
    else if (i % 500 === 3) wanted.push(send('chat', 'fleet:a', ['fleet:a']))
    else send('activity', 'fleet:a')
  }
  wanted.reverse()
  const pages = () => {
    const seen = []
    for (let beforeId = Number.MAX_SAFE_INTEGER; ;) {
      const page = store.getFleetEventsPage({ agent: 'fleet:a', beforeId, limit: 4, types: ['chat'] })
      if (!page.length) break
      seen.push(...page.map(e => e.id)); beforeId = page.at(-1).id
    }
    return seen
  }
  assert.ok(store._hasIndex('idx_events_from_type_ts'))
  assert.deepEqual(pages(), wanted)
  // A store that has not had the attended build reads the older index.
  store.db.exec('DROP INDEX idx_events_from_type_ts'); store._indexPresence.clear()
  assert.deepEqual(pages(), wanted)
  assert.equal(store.getFleetEventsPage({ agent: 'fleet:a', limit: 3 }).length, 3)
  assert.deepEqual(store.getFleetEventsPage({ agent: 'fleet:a', limit: 3, types: ['report'] }), [])
})
