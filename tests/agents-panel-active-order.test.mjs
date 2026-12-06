// The Agents panel's Active order is the timestamp its recency label shows, so
// an update that changes no agent's activity moves no row.
//
// Runs the panel's own `sortedAgents` computation, sliced from the component
// source (the way thread-task.test.mjs runs the server's search dispatch), so the
// same test reads the previous computation too. That one keyed rows on when they
// entered their displayed bucket, stamped with the client clock at recompute, and
// rebucketed everyone on whatever update came next.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import test from 'node:test'

registerHooks({ load(url, context, next) {
  return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : next(url, context)
} })

const { orderFleetAgentDirectory } = await import('../src/shapes/FleetAgentDirectoryModel.ts')
const { fleetAgentCategory, formatFleetAgentRelativeTime } = await import('../src/shapes/FleetAgentDirectoryModel.ts')
const { sortableAgent } = await import('../src/shapes/fleet-agent-list-item.ts')

const SOURCE = process.env.AGENTS_PANEL_SOURCE || new URL('../src/shapes/FleetAgentsShape.tsx', import.meta.url)

function panelOrder() {
  const source = readFileSync(SOURCE, 'utf8')
  const start = source.indexOf('const sortedAgents = useMemo(() => {')
  const end = source.indexOf('\n  }, [directoryContext, view', start)
  assert.ok(start > 0 && end > start, 'the panel computes its sorted rows in one memo')
  const params = ['directoryContext', 'view', 'orderKeys', 'tasks', 'getTasksForAgent',
    'sortableRef', 'bandStateRef', 'previousRenderedOrder', 'formatFleetAgentRelativeTime', 'sortableAgent', 'orderFleetAgentDirectory', 'fleetAgentCategory']
  // Type-stripped as a whole function, since a bare body's return is not a program.
  const fn = stripTypeScriptTypes(`function sortedAgents(${params.join(', ')}) {${source.slice(source.indexOf('{', start) + 1, end)}\n}`)
  const compute = new Function(`${fn}\nreturn sortedAgents`)()
  // The refs persist across recomputes, as the component's do.
  const sortableRef = { current: new WeakMap() }
  const bandStateRef = { current: new Map() }
  const previousRenderedOrder = { current: null }
  const orderKeys = { names: new Map(), models: new Map(), modelCatalog: new Map(), projects: new Map() }
  return (agents, asc = false) => {
    const view = { sort: 'active', asc }
    const ids = compute({ agents }, view, orderKeys, [], () => [], sortableRef, bandStateRef,
      previousRenderedOrder, formatFleetAgentRelativeTime, sortableAgent, orderFleetAgentDirectory, fleetAgentCategory).map(a => a.id)
    previousRenderedOrder.current = { ...view, ranks: new Map(ids.map((id, index) => [id, index])) }
    return ids
  }
}

test('heartbeat, tool, and unrelated updates preserve the rendered order within a visible bin', () => {
  const realNow = Date.now
  const T = Date.parse('2026-11-29T12:00:00Z')
  let clock = T
  Date.now = () => clock
  try {
    const order = panelOrder()
    const iso = ms => new Date(ms).toISOString()
    const c = { id: 'fleet:c', friendly_name: 'c', last_active: iso(T - 20_000) }
    const d = { id: 'fleet:d', friendly_name: 'd', last_active: iso(T - 30_000) }
    assert.deepEqual(order([d, c]), ['fleet:c', 'fleet:d'])

    const afterHeartbeat = { ...d, last_active: iso(T - 10_000) }
    assert.deepEqual(order([c, afterHeartbeat]), ['fleet:c', 'fleet:d'])
    const afterTool = { ...afterHeartbeat, last_active: iso(T - 5_000) }
    assert.deepEqual(order([afterTool, c]), ['fleet:c', 'fleet:d'])

    const other = { id: 'fleet:e', friendly_name: 'e', last_active: iso(T - 3_600_000 * 5) }
    assert.deepEqual(order([other, afterTool, c]), ['fleet:c', 'fleet:d', 'fleet:e'])
    clock = T + 70_000
    assert.deepEqual(order([other, c, afterTool]), ['fleet:c', 'fleet:d', 'fleet:e'], 'both now rows entered 1m together')
    assert.deepEqual(order([c, afterTool], true), ['fleet:c', 'fleet:d'])
    assert.deepEqual(order([c, afterTool], false), ['fleet:d', 'fleet:c'], 'an explicit sort starts with raw timestamp order')
    assert.deepEqual(order([{ ...c, last_active: iso(clock) }, afterTool]), ['fleet:c', 'fleet:d'], 'a changed visible bin can move a row')
  } finally {
    Date.now = realNow
  }
})

test('a child in the same visible bin cannot move its family past another row', () => {
  const order = panelOrder()
  const now = Date.now()
  const parent = { id: 'fleet:p', last_active: new Date(now - 20_000).toISOString() }
  const other = { id: 'fleet:o', last_active: new Date(now - 10_000).toISOString() }
  const child = { id: 'fleet:c', parent_agent_id: parent.id, last_active: new Date(now - 30_000).toISOString() }
  assert.deepEqual(order([parent, other, child]), ['fleet:o', 'fleet:p', 'fleet:c'])
  assert.deepEqual(order([parent, other, { ...child, last_active: new Date(now).toISOString() }]), ['fleet:o', 'fleet:p', 'fleet:c'])
})

test('equal activity times fall to the id, so the order is total', () => {
  const order = panelOrder()
  const at = new Date(Date.now() - 5_000).toISOString()
  const rows = ['fleet:b', 'fleet:a', 'fleet:c'].map(id => ({ id, friendly_name: id, last_active: at }))
  assert.deepEqual(order(rows), ['fleet:a', 'fleet:b', 'fleet:c'])
  assert.deepEqual(order([...rows].reverse()), ['fleet:a', 'fleet:b', 'fleet:c'])
})
