// The main panel holds while hovered or grabbing. The chat Filter holds
// from the first interaction with the roster until the picker closes.
// Both refresh values in place and take an explicit sort immediately.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

const React = await import('react')
const { act, createElement: h } = React
const { createRoot } = await import('react-dom/client')
const { heldOrder, useHeldOrder } = await import('../src/shapes/held-order')

type Row = { id: string; ago: string }
const sorted = (rows: Row[]) => rows

function List({ rows, holding, sort }: { rows: Row[]; holding: boolean; sort: string }) {
  const shown = useHeldOrder(rows, holding, sort, (row: Row) => row.id)
  return h('ol', null, shown.map(row => h('li', { key: row.id }, `${row.id} ${row.ago}`)))
}

async function mount() {
  const root = createRoot(document.getElementById('root')!)
  const render = (rows: Row[], holding: boolean, sort = 'active:desc') =>
    act(async () => root.render(h(List, { rows: sorted(rows), holding, sort })))
  const shown = () => [...document.querySelectorAll('li')].map(li => li.textContent)
  return { render, shown, unmount: () => act(async () => root.unmount()) }
}

test('while held, a live update refreshes values in place and moves no row; passive order resumes after', async () => {
  const list = await mount()
  await list.render([{ id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }, { id: 'c', ago: '5m' }], false)
  assert.deepEqual(list.shown(), ['a 1m', 'b 2m', 'c 5m'])
  // The person starts choosing a name.
  await list.render([{ id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }, { id: 'c', ago: '5m' }], true)
  // c acts: passively it would jump to the top.
  await list.render([{ id: 'c', ago: 'now' }, { id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }], true)
  assert.deepEqual(list.shown(), ['a 1m', 'b 2m', 'c now'], 'c shows its new value where it was')
  // The interaction ends: the activity order returns.
  await list.render([{ id: 'c', ago: 'now' }, { id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }], false)
  assert.deepEqual(list.shown(), ['c now', 'a 1m', 'b 2m'])
  await list.unmount()
})

test('while held, a row a filter edit adds takes its sorted slot, and an explicit sort reorders at once', async () => {
  const list = await mount()
  await list.render([{ id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }, { id: 'c', ago: '5m' }], true)
  await list.render([{ id: 'c', ago: 'now' }, { id: 'd', ago: '30s' }, { id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }], true)
  assert.deepEqual(list.shown(), ['a 1m', 'd 30s', 'b 2m', 'c now'], 'd enters at its slot; a, b, c keep their order')
  await list.render([{ id: 'a', ago: '1m' }, { id: 'b', ago: '2m' }, { id: 'c', ago: 'now' }, { id: 'd', ago: '30s' }], true, 'name:asc')
  assert.deepEqual(list.shown(), ['a 1m', 'b 2m', 'c now', 'd 30s'], 'the sort the person chose applies now')
  await list.unmount()
})

test('heldOrder keeps the held rows\' order and drops rows that no longer match', () => {
  const rows = ['c', 'x', 'a'].map(id => ({ id }))
  assert.deepEqual(heldOrder(['a', 'b', 'c'], rows, row => row.id).map(row => row.id), ['a', 'x', 'c'])
  assert.deepEqual(heldOrder(null, rows, row => row.id).map(row => row.id), ['c', 'x', 'a'], 'nothing held: the current order')
})

// Check the event wiring separately from the hook behavior below.
test('the Agents panel holds while hovered or grabbing and Filter holds from the first interaction', () => {
  const panel = readFileSync(new URL('../src/shapes/FleetAgentsShape.tsx', import.meta.url), 'utf8')
  assert.match(panel, /const shownAgents = useHeldOrder\(sortedAgents, holding, `\$\{view\.sort\}:\$\{view\.asc\}`, agentId, arrivals\)/)
  assert.match(panel, /useAgentDirectoryOrder\(\s*directoryContext, view, tasks, projectContextNames, catalogModels, panelHovered \|\| grabbing,/)
  assert.match(panel, /projectFleetAgentDirectoryFolding\(shownAgents,/, 'the rows shown are the held ones')
  assert.match(panel, /onPointerEnter=\{\(\) => setPanelHovered\(true\)\}\s+onPointerLeave=\{\(\) => setPanelHovered\(false\)\}/)
  assert.match(panel, /dragRef\.current = initialDrag\s+setGrabbing\(true\)/, 'a grab starts the hold')
  const chat = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  assert.match(chat, /useAgentDirectoryOrder\(\s*choices, view, tasks, projects, spawnModels, heldView !== null, 'append',/)
  assert.match(chat, /className="fleet-agents-body"\s+onPointerEnter=\{holdOrder\}\s+onPointerDownCapture=\{holdOrder\}\s+onFocusCapture=\{holdOrder\}\s+onScroll=\{\(e\) => \{\s+holdOrder\(\)/)
  assert.match(chat, /chatFilterAgentRows\(filterRows, choiceQuery, choiceScope\)/)
  assert.match(chat, /<FleetAgentDirectoryHeader compact view=\{view\} sortBy=\{sort => setHeldView\(clickColumn\(view, sort\)\)\}/)
  assert.match(chat, /setChoiceQuery\(e.target.value\); families.clearSearchFolds\(\)/)
  assert.doesNotMatch(chat, /setPref\('fleet-agents-view'|useFleetProjects\(/)
})

// Run the picker and shared hooks with React, leaving out the live fleet connection
// and canvas imports as in agents-panel-active-order.test.mjs.
registerHooks({ load(url, context, next) {
  return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : next(url, context)
} })
async function loadPicker(live: Record<string, unknown>) {
  const model = await import('../src/shapes/FleetAgentDirectoryModel')
  const order = await import('../src/shapes/fleet-agent-panel-order')
  const { sortableAgent } = await import('../src/shapes/fleet-agent-list-item')
  const panel = readFileSync(new URL('../src/shapes/FleetAgentsShape.tsx', import.meta.url), 'utf8')
  const chat = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  const hooks = panel.slice(panel.indexOf('export function useAgentDirectoryOrder('), panel.indexOf('function FleetAgentsInner('))
  const start = chat.indexOf('  const savedView =', chat.indexOf('export function FleetChatFilterMode('))
  const picker = chat.slice(start, chat.indexOf('  const { startDrag }', start))
  const deps = {
    ...model, ...order, sortableAgent, useHeldOrder, agentDisplayLabel: model.fleetAgentDisplayLabel,
    useState: React.useState, useRef: React.useRef, useCallback: React.useCallback, useMemo: React.useMemo,
    useEffect: React.useEffect, useLayoutEffect: React.useLayoutEffect, useSyncExternalStore: React.useSyncExternalStore,
    ROW_CLOCK_MS: 10000, FILTER_SEARCH_PAUSE_MS: 20, agentId: (row: Row) => row.id,
    subscribePref: () => () => {}, getPref: () => undefined, loadAwakeFleetAgents: async () => {},
    findFleetAgents: async () => null,
    useChatSpawnModels: () => (live.useFleetAgentHoverActions as (() => any) | undefined)?.()?.getDirectoryMetadata?.()?.spawnModels || [],
    ...live,
  }
  const usePicker = new Function(...Object.keys(deps), stripTypeScriptTypes(`
    ${hooks.replaceAll('export function', 'function')}
    function usePicker(choiceAgents, choiceQuery, choiceScope, tasks) {
      ${picker}
      return { families, view, setView: setHeldView, visibleFilterRows, getTasksForAgent, holdOrder, findMoreRef }
    }
  `) + '\nreturn usePicker')(...Object.values(deps))
  return { usePicker, order }
}

test('Filter follows late names and the Agents sort until interaction, then keeps targets still', async t => {
  const agent = (name: string, status = 'awake') => ({
    id: 'fleet:' + name, friendly_name: name, labels: [], runtime_status: { kind: 'ai', status },
  })
  const a = agent('a', 'hibernating'), b = agent('b'), c = agent('c'), d = agent('d')
  const metadata = { projects: [], spawnModels: [] }
  const hover = { subscribe: () => () => {}, getDirectoryMetadata: () => metadata }
  let saved = { sort: 'name', asc: false }
  let notify: () => void
  const { usePicker, order } = await loadPicker({
    getPref: () => saved,
    subscribePref: (listener: () => void) => { notify = listener; return () => {} },
    useFleetAgentHoverActions: () => hover,
  })
  const noTasks: never[] = []
  let state: ReturnType<typeof usePicker>
  function Probe({ agents }: { agents: unknown[] }) {
    const current = usePicker(agents, '', 'all', noTasks)
    React.useLayoutEffect(() => { state = current })
    return null
  }
  const root = createRoot(document.getElementById('root')!)
  t.after(() => act(async () => root.unmount()))
  const show = (...agents: unknown[]) => act(async () => root.render(h(Probe, { agents })))
  const names = () => state.visibleFilterRows.map((row: { exactName: string }) => row.exactName).join('')
  const changePref = (asc: boolean) => act(async () => { saved = { sort: 'name', asc }; notify() })

  await show()
  await show(b, d)
  assert.equal(names(), 'db')
  await changePref(true)
  assert.equal(names(), 'bd', 'a delayed preference applies without waiting for another roster update')
  await show(b, d, c)
  assert.equal(names(), 'bcd', 'an awake name arrives after the lookup resolves')
  await show(b, d, c, a)
  assert.equal(names(), 'abcd', 'a sleeping name arriving later still belongs in the initial order')

  await act(async () => state.holdOrder())
  await changePref(false)
  assert.equal(names(), 'abcd', 'the Agents preference no longer moves a target')
  await show(b, d, c, a, agent('ax'))
  assert.equal(names(), 'abcdax', 'new names go last once a person is interacting')
  await act(async () => state.setView(order.clickColumn(state.view, 'name')))
  assert.equal(names(), 'dcbaxa', 'an explicit local sort takes effect immediately')
  await changePref(true)
  assert.equal(names(), 'dcbaxa', 'the local sort survives later preference updates')
})

test('searching the Filter tab asks the server for agents the page does not hold', async t => {
  const metadata = { projects: [], spawnModels: [] }
  const hover = { subscribe: () => () => {}, getDirectoryMetadata: () => metadata }
  const asked: { text: string; cursor: string | null; signal: AbortSignal }[] = []
  let fail = false
  const { usePicker } = await loadPicker({
    useFleetAgentHoverActions: () => hover,
    findFleetAgents: async (text: string, cursor: string | null, signal: AbortSignal) => {
      asked.push({ text, cursor, signal })
      if (fail) throw new Error('offline')
      return cursor ? null : 'page-2'
    },
  })
  t.mock.method(console, 'warn', () => {})
  const none: never[] = []
  let state: ReturnType<typeof usePicker>
  function Probe({ query }: { query: string }) {
    const current = usePicker(none, query, 'all', none)
    React.useLayoutEffect(() => { state = current })
    return null
  }
  const root = createRoot(document.getElementById('root')!)
  t.after(() => act(async () => root.unmount()))
  const type = (query: string) => act(async () => root.render(h(Probe, { query })))
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 60)) })
  const more = async () => { await act(async () => state.findMoreRef.current()) ; await settle() }
  const calls = () => asked.map(call => [call.text, call.cursor])

  await type('')
  await settle()
  assert.deepEqual(calls(), [], 'an empty box searches nothing')
  await type('pro')
  await type('proof ')
  await settle()
  assert.deepEqual(calls(), [['proof', null]], 'only the finished word is searched')
  await more()
  await more()
  assert.deepEqual(calls(), [['proof', null], ['proof', 'page-2']], 'scrolling reads the rest, once')
  fail = true
  await type('other')
  assert.equal(asked[0].signal.aborted, true, 'typing on cancels the earlier search')
  await settle()
  fail = false
  await more()
  assert.deepEqual(calls().slice(2), [['other', null], ['other', null]], 'a failed search is tried again')
  await type('')
  assert.equal(state!.findMoreRef.current, null, 'a cleared box pages the list as before')
})

test('chat folds a large family, searches behind it, and restores the fold and held sort', async () => {
  const saved = Object.freeze({ sort: 'active', asc: false })
  let metadata = { projects: [] as string[], spawnModels: [] as { alias: string; level: number }[] }
  const hover = { subscribe: () => () => {}, getDirectoryMetadata: () => metadata }
  const { usePicker, order } = await loadPicker({ getPref: () => saved, useFleetAgentHoverActions: () => hover })

  const awake = { kind: 'ai', status: 'awake' }
  const parent = { id: 'fleet:parent', friendly_name: 'Alpha', runtime_status: awake, labels: ['zulu'], model: 'yy' }
  const other = { id: 'fleet:other', friendly_name: 'Beta', runtime_status: awake, labels: ['bravo'], model: 'zz' }
  const children = Array.from({ length: 40 }, (_, i) => ({
    id: 'fleet:child' + i, friendly_name: 'Alpha:Child' + i, parent_agent_id: parent.id,
    metadata: { native_subagent: true }, runtime_status: i ? awake : { kind: 'ai', status: 'hibernating' },
    last_active: i === 1 ? new Date().toISOString() : undefined,
  }))
  const agents = [other, ...children, parent]
  const tasks = [{ agent: parent.id, title: 'Review', status: 'pending' }]
  let state: ReturnType<typeof usePicker>
  function Probe({ query, scope }: { query: string; scope: string }) {
    const current = usePicker(agents, query, scope, tasks)
    React.useLayoutEffect(() => { state = current }, [current])
    return null
  }
  const root = createRoot(document.getElementById('root')!)
  const render = (query = '', scope = 'all') => act(async () => {
    state?.families.clearSearchFolds()
    root.render(h(Probe, { query, scope }))
  })
  const ids = () => state.families.childFolding.visibleAgents.map((agent: Row) => agent.id)
  const cycle = () => act(async () => {
    const { childFolding, expandedId, cycleAgentState } = state.families
    cycleAgentState(parent.id, expandedId === parent.id, childFolding.childCounts.get(parent.id), childFolding.foldedParentIds.has(parent.id))
  })
  const sort = (column: Parameters<typeof order.clickColumn>[1]) => act(async () => {
    state.setView(order.clickColumn(state.view, column))
  })
  try {
    await render()
    assert.equal(ids().length, 42)
    assert.equal(ids()[0], parent.id, 'the active child places the parent first')
    assert.equal(state.families.placementLeads.get(parent.id).id, children[1].id)
    assert.equal(state.getTasksForAgent(parent.id)[0].title, 'Review')
    await cycle()
    assert.equal(state.families.expandedId, parent.id)
    await cycle()
    assert.deepEqual(ids(), [parent.id, other.id])
    await render('Alpha')
    assert.equal(ids().length, 41, 'matching the parent reveals matching children too')
    await render('Child0')
    assert.deepEqual(ids(), [children[0].id])
    assert.equal(state.visibleFilterRows[0].exactName, 'Alpha:Child0')
    assert.equal(state.visibleFilterRows[0].prettyName, 'Alpha:Child0')
    await render('Child0', 'awake')
    assert.deepEqual(ids(), [])
    await render()
    assert.deepEqual(ids(), [parent.id, other.id])
    await sort('model')
    metadata = { ...metadata, spawnModels: [{ alias: 'zz', level: 1 }, { alias: 'yy', level: 2 }] }
    await render()
    assert.deepEqual(ids(), [parent.id, other.id], 'late model data cannot move held rows')
    await sort('project')
    metadata = { ...metadata, projects: ['bravo', 'zulu'] }
    await render()
    assert.deepEqual(ids(), [parent.id, other.id], 'late project data cannot move held rows')
    await sort('model')
    assert.deepEqual(ids(), [other.id, parent.id], 'explicit model sort uses catalog levels')
    await sort('project')
    assert.deepEqual(ids(), [other.id, parent.id], 'explicit Label sort uses known projects')
    await sort('name')
    assert.deepEqual(ids(), [parent.id, other.id])
    await sort('name')
    assert.deepEqual(ids(), [other.id, parent.id])
    await sort('active')
    assert.deepEqual(state.view, saved)
    await cycle()
    assert.equal(ids().length, 42)
  } finally {
    await act(async () => root.unmount())
  }
})
