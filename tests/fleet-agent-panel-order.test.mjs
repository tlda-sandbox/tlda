import test from 'node:test'
import assert from 'node:assert/strict'
import { agentPanelSortDescription, agentPanelActivityOrder, agentPanelColumnOrder, clickColumn, fleetAgentActivityBin, fleetAgentProject, firstClickAscending, normalizeAgentsView, shouldPageMoreAgentRows } from '../src/shapes/fleet-agent-panel-order.ts'
import { formatFleetAgentRelativeTime } from '../src/shapes/FleetAgentDirectoryModel.ts'

test('a stored view from before the table sorted by its headers reads as the default', () => {
  // The two shapes stored on testing on 2026-11-14.
  assert.deepEqual(normalizeAgentsView({ sort: 'active', foldProjects: false }), { sort: 'active', asc: false })
  assert.deepEqual(normalizeAgentsView({ sort: 'priority', foldProjects: false }), { sort: 'active', asc: false })
  for (const old of ['contact', 'status', 'ctx']) assert.equal(normalizeAgentsView({ sort: old }).sort, 'active')
  assert.deepEqual(normalizeAgentsView(null), { sort: 'active', asc: false })
  assert.deepEqual(normalizeAgentsView({ sort: 'model', asc: false, scope: 'awake' }), { sort: 'model', asc: false })
  assert.deepEqual(normalizeAgentsView({ sort: 'name' }), { sort: 'name', asc: true }, 'a missing direction is the column\'s natural one')
})

test('a header click sorts names A→Z and quantities biggest first; a second click reverses', () => {
  for (const sort of ['name', 'model', 'project']) assert.equal(firstClickAscending(sort), true, sort)
  for (const sort of ['active', 'task']) assert.equal(firstClickAscending(sort), false, sort)
  const view = { sort: 'active', asc: false }
  const byName = clickColumn(view, 'name')
  assert.deepEqual(byName, { sort: 'name', asc: true })
  assert.deepEqual(clickColumn(byName, 'name'), { sort: 'name', asc: false })
  assert.deepEqual(clickColumn(byName, 'task'), { sort: 'task', asc: false })
})

const agents = [
  { id: 'a', name: 'alpha', model: 'sonnet', ctx: 40, task: { rank: 1, text: 'later' }, project: 'paper', _ts: 30, _band: '1m', _bandEnteredAt: 30 },
  { id: 'b', name: 'bravo', model: '', ctx: null, task: null, project: '', _ts: 50, _band: 'now', _bandEnteredAt: 50 },
  { id: 'c', name: 'charlie', model: 'fable', ctx: 90, task: { rank: 0, text: 'now' }, project: 'course', _ts: 10, _band: '2m', _bandEnteredAt: 10 },
  { id: 'd', name: 'delta', model: 'opus', ctx: undefined, task: null, project: 'app', _ts: 0, _band: '', _bandEnteredAt: 0 },
]

test('Model header reverses catalog order like the other headers and ignores retired modes', () => {
  let view = { sort: 'active', asc: false }
  const descriptions = []
  for (let i = 0; i < 3; i++) {
    view = clickColumn(view, 'model')
    descriptions.push(agentPanelSortDescription(view))
  }
  assert.deepEqual(descriptions, [
    'Model · catalog first–last (group, then level; unknown last)',
    'Model · catalog last–first (group, then level; unknown last)',
    'Model · catalog first–last (group, then level; unknown last)',
  ])
  for (const modelOrder of ['catalog', 'name', 'price']) {
    assert.deepEqual(normalizeAgentsView({ sort: 'model', modelOrder, asc: false }), { sort: 'model', asc: false })
  }
  for (const sort of ['name', 'active', 'task', 'project']) {
    assert.notEqual(agentPanelSortDescription({ sort, asc: true }), agentPanelSortDescription({ sort, asc: false }))
  }
})
const keys = { name: a => a.name, model: a => a.model, task: a => a.task, project: a => a.project }
const order = (sort, asc) => [...agents].sort((x, y) => agentPanelColumnOrder(x, y, { sort, asc }, keys)).map(a => a.id)

test('each column orders by what it shows, and blank cells sort last in either direction', () => {
  assert.deepEqual(order('name', true), ['a', 'b', 'c', 'd'])
  assert.deepEqual(order('name', false), ['d', 'c', 'b', 'a'])
  assert.deepEqual(order('model', true), ['c', 'd', 'a', 'b'], 'fable, opus, sonnet, then the blank model')
  assert.deepEqual(order('model', false), ['a', 'd', 'c', 'b'])
  assert.deepEqual(order('task', false), ['c', 'a', 'b', 'd'], 'an awake agent\'s task, then a hibernating one\'s, then none')
  assert.deepEqual(order('task', true), ['a', 'c', 'b', 'd'], 'reversed among those with a task; none still last')
  assert.deepEqual(order('project', true), ['d', 'c', 'a', 'b'])
  assert.deepEqual(order('project', false), ['a', 'c', 'd', 'b'])
  assert.deepEqual(order('active', false), ['b', 'a', 'c', 'd'], 'newest first')
  assert.deepEqual(order('active', true), ['c', 'a', 'b', 'd'])
})

test('Active ranks and labels share the exact minute, hour, and day boundaries', () => {
  const now = 2_000_000_000_000
  for (const [age, bin, label] of [
    [59_999, 0, 'now'], [60_000, 1, '1m'], [3_599_999, 59, '59m'],
    [3_600_000, 60, '1h'], [86_399_999, 1380, '23h'], [86_400_000, 1440, '1d'],
  ]) {
    assert.equal(fleetAgentActivityBin(now - age, now), bin)
    assert.equal(formatFleetAgentRelativeTime(now - age, now), label)
  }
  assert.equal(fleetAgentActivityBin(0, now), null)
  assert.equal(formatFleetAgentRelativeTime(0, now), '')
})

test('Active ties use rendered order across activity and unrelated updates', () => {
  const now = 2_000_000_000_000
  const a = { id: 'a', _ts: now - 5000 }
  const b = { id: 'b', _ts: now - 1000 }
  const update = { now, prevOrder: new Map([['a', 0], ['b', 1]]) }
  for (const pair of [[a, b], [a, { ...b, _ts: now }], [{ ...a, name: 'unrelated change' }, b]]) {
    assert.ok(agentPanelActivityOrder(...pair, -1, update) < 0)
  }
  assert.ok(agentPanelActivityOrder(a, b, -1, { now }) > 0, 'initial order falls back to raw time')
  assert.ok(agentPanelActivityOrder(a, { ...a, id: 'b' }, -1, { now }) < 0, 'equal initial timestamps fall back to id')
  assert.ok(agentPanelActivityOrder(a, { ...b, _ts: now - 60_000 }, 1, update) > 0, 'a different bin takes precedence')
})

test('the project an agent is labelled with', () => {
  assert.equal(fleetAgentProject({ labels: ['project:course'] }), 'course')
  assert.equal(fleetAgentProject({ labels: ['chapter'] }, ['course', 'chapter']), 'chapter')
  assert.equal(fleetAgentProject({ metadata: { cwd: '/work/course' } }, ['course']), 'course')
})

test('endReached pages once per new row count', () => {
  assert.equal(shouldPageMoreAgentRows([], -1), false)
  const rows = [{ type: 'agent' }, { type: 'agent' }]
  assert.equal(shouldPageMoreAgentRows(rows, -1), true)
  assert.equal(shouldPageMoreAgentRows(rows, rows.length), false, 'a page that added no rows stops paging')
  assert.equal(shouldPageMoreAgentRows([...rows, { type: 'agent' }], rows.length), true)
})
