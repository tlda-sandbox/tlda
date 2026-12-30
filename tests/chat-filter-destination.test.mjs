import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { buildFleetAgentFilter, buildFleetDmFilter, matchesFleetFilter } from '../shared/filter-semantics.mjs'
import { filterPreviewForDropRole, resolveDropCommit, resolveReleaseRole } from '../src/shapes/fleet-filter-drop-preview.ts'
import { choiceTaskChips } from '../src/shapes/fleet-task-inbox.mjs'

function extract(file, ...names) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declarations = new Map()
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text)) declarations.set(node.name.text, node.getText(ast))
    if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(ast))) {
      const name = node.name.getText(ast)
      declarations.set(name, `export const ${name} = ${node.initializer.getText(ast)}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  for (const name of names) assert.ok(declarations.has(name), name)
  return ts.transpileModule([...declarations.values()].join('\n'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText
}

test('standalone chips follow the command target while replies and task choices stay with their author', () => {
  const code = extract('../src/shapes/FleetChatShape.tsx',
    'suggestionOwnerId', 'suggestionTargetId', 'groupKeyOf', 'suggestionDisplayGroup', 'groupChips',
    'suggestionsPending', 'ctxRelevantAgentIds',
    'ThinkingStatus', 'SuggestionGroup')
  const action = { id: 'a', from: 'todd', targetId: 'alpha', group: 'actions', label: 'hand off', command: 'handoff' }
  const other = { ...action, id: 'b', targetId: 'beta' }
  const reply = { ...action, id: 'reply', from: 'author', messageId: 0 }
  const own = { id: 'own', from: 'author', label: 'continue' }
  const [choice] = choiceTaskChips([{ id: 'task', agent: 'reader', delegated_by: 'author',
    metadata: { choice: { options: [{ label: 'yes', targetId: 'alpha' }] } } }], 'reader')
  const suggestionsAll = [action, { ...action, id: 'duplicate' }, other, reply, own, choice]
  const agents = ['reader', 'todd', 'alpha', 'beta', 'author'].map(id => ({ id }))
  const sent = [], cleared = [], answered = []
  function chat(dnfFilter) {
    const rows = [], targets = [], picks = []
    const status = { thinkingAgents: new Map(), compactingAgents: new Map(), contextPercent: new Map(),
      hibernatingAgents: new Set(), statusTargetIds: null }
    const scope = {
      ...status, exports: {}, dnfFilter, suggestionsAll, agents, matchesFleetFilter, EMPTY_SUGGESTIONS: [],
      events: [], filterKey: '', getHumanId: () => 'reader', getHumanName: () => 'reader',
      useMemo: fn => fn(), useEffect() {}, useRef: () => ({}), useToasts: () => ({}),
      PrettyName: 'name', ContextBadge: 'badge', stopEventPropagation() {}, setSuggestionTip() {},
      React: { createElement(type, props) {
        if (type === 'name') rows.push(props.prettyName)
        if (type === scope.SuggestionGroup) { targets.push(props.agentName); type(props) }
        if (props?.className === 'suggestion-chip-label') picks.push(props.onPointerUp)
      } },
      sendMessage: (...args) => sent.push(args), clearGroup: (...args) => cleared.push(args),
      answerChoiceTask: async (id, { optionIndex }) => answered.push([id, optionIndex]),
    }
    runInNewContext(code, scope)
    const { suggestionsPending, ctxRelevantAgentIds } = scope.exports
    scope.ThinkingStatus({ ...status, suggestions: suggestionsPending, ctx: { getAgents: () => agents, agentLabel: id => id, agentPrettyName: id => id } })
    return { ids: Array.from(suggestionsPending, s => s.id), rows, targets, picks, ctxRelevantAgentIds }
  }
  const dm = id => chat(buildFleetDmFilter('reader', id))
  const alpha = dm('alpha')
  assert.deepEqual(alpha.ids, ['a'])
  assert.deepEqual(alpha.rows, ['todd'])
  assert.deepEqual([...alpha.ctxRelevantAgentIds].sort(), ['alpha', 'todd'])
  assert.deepEqual(chat(buildFleetAgentFilter('alpha')).ids, ['a'])
  assert.deepEqual(dm('beta').ids, ['b'])
  assert.deepEqual(dm('todd').ids, [])
  const all = chat([])
  assert.deepEqual(all.ids, ['a', 'b', 'reply', 'own', choice.id])
  assert.deepEqual(all.targets, ['alpha', 'beta', 'author', 'author', 'author'])
  all.picks[1]({})
  const author = dm('author')
  assert.deepEqual(author.ids, ['reply', 'own', choice.id])
  author.picks[0]({})
  author.picks[2]({})
  assert.deepEqual(sent, [['beta', 'handoff'], ['author', 'handoff']])
  assert.deepEqual(cleared, [['todd', '::actions'], ['author', '::actions']])
  assert.deepEqual(answered, [['task', 0]])
})

test('a named suggestion and live status share one agent row, while distinct IDs stay separate', () => {
  const code = extract('../src/shapes/FleetChatShape.tsx',
    'suggestionOwnerId', 'suggestionTargetId', 'groupKeyOf', 'suggestionDisplayGroup', 'groupChips',
    'suggestionsPending', 'ThinkingStatus')
  const alpha = { id: 'fleet:a', friendly_name: 'alpha' }
  const beta = { id: 'fleet:b', friendly_name: 'beta', parent_agent_id: alpha.id }
  const retired = { id: 'fleet:old', friendly_name: 'alpha', dead: true }
  const agents = [retired, alpha, beta]
  const action = { id: 'offer', from: 'alpha', label: 'continue', command: 'go' }
  function render(dnfFilter, ids, suggestionsAll) {
    const names = [], chips = []
    const scope = {
      exports: {}, dnfFilter, agents, suggestionsAll, matchesFleetFilter,
      EMPTY_SUGGESTIONS: [], getHumanId: () => 'reader', getHumanName: () => 'reader',
      useMemo: fn => fn(), useEffect() {}, PrettyName: 'name', ContextBadge: 'badge',
      ElapsedTime: 'elapsed', SuggestionGroup: 'group',
      React: { createElement(type, props) {
        if (type === 'name') names.push(props.prettyName)
        if (type === 'group') chips.push(Array.from(props.chips))
      } },
    }
    runInNewContext(code, scope)
    scope.ThinkingStatus({
      thinkingAgents: new Map(agents.map(a => [a.id, 123])),
      compactingAgents: new Map([[alpha.id, 124]]), hibernatingAgents: new Set([alpha.id]),
      statusTargetIds: new Set(ids), contextPercent: new Map(), suggestions: scope.exports.suggestionsPending,
      ctx: { getAgents: () => agents, agentPrettyName: () => null, agentLabel: id => id,
        agentFullName: id => agents.find(a => a.id === id)?.friendly_name ?? id },
    })
    return { names, chips }
  }
  const dm = buildFleetDmFilter('reader', 'alpha')
  assert.deepEqual(render(dm, [alpha.id], []), { names: ['alpha'], chips: [] })
  assert.deepEqual(render(dm, [alpha.id], [action]), { names: ['alpha'], chips: [[action]] })
  const named = { ...action, targetId: alpha.id, group: 'actions' }
  const byId = { ...named, id: 'another', from: alpha.id }
  assert.deepEqual(render(dm, [alpha.id], [named, byId]), { names: ['alpha'], chips: [[named], [byId]] })
  const both = [...dm, ...buildFleetDmFilter('reader', 'beta')]
  assert.deepEqual(render(both, [alpha.id, beta.id], [action]), { names: ['alpha', 'beta'], chips: [[action]] })
})

// Five zones tile the x500 y600 w300 h400 frame (same frame as
// tests/r6-drop-roles.test.mjs).
const ZONE_RECTS = {
  group: { x: 500, y: 600, w: 100, h: 200 },
  replace: { x: 500, y: 800, w: 100, h: 200 },
  send: { x: 600, y: 600, w: 200, h: 130 },
  to: { x: 600, y: 730, w: 200, h: 135 },
  from: { x: 600, y: 865, w: 200, h: 135 },
}
const ZONE_CENTER = {
  group: { x: 550, y: 700 },
  replace: { x: 550, y: 900 },
  send: { x: 700, y: 665 },
  to: { x: 700, y: 797 },
  from: { x: 700, y: 932 },
}

function commitHarness(preview) {
  const chat = { id: 'shape:inbox', type: 'fleet-chat' }
  const editor = { getShape: id => id === chat.id ? chat : undefined, markHistoryStoppingPoint() {} }
  const sourceEditor = { getShape: () => undefined }
  const appliedFilters = [], appliedSends = [], events = []
  const exports = {}
  runInNewContext(extract('../src/shapes/FleetPillShape.tsx', 'commitRegisteredChatFilterDrop'), {
    exports, filterDropPreview: preview, filterPreviewForDropRole,
    resolveReleaseRole, resolveDropCommit,
    applyFilterPreviewWithIntent: (...args) => appliedFilters.push(args),
    applySendTargetsPreviewWithIntent: (...args) => appliedSends.push(args),
    chatInsertBus: { dispatchEvent: event => events.push(event) },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail } },
    completeFleetAgentChatDrop() {}, getHumanId() {}, getDeviceId() {},
  })
  let target
  const wiring = {}
  runInNewContext(extract('../src/shapes/FleetChatShape.tsx', 'setShapeContainer'), {
    exports: wiring, useCallback: fn => fn, editor, shape: chat, isMiniChat: false,
    shapeContainerRef: {}, dropRegistrationRef: {}, setPillOver() {}, interactionFrameRef: { current: {} },
    registerWMDropTarget: (_element, registered) => { target = registered; return () => {} },
    commitRegisteredChatFilterDrop: exports.commitRegisteredChatFilterDrop,
    dropPillOnTarget: () => assert.fail('an accepted target must not run the canvas fallback'),
  })
  wiring.setShapeContainer({ getBoundingClientRect: () => ({ x: 500, y: 600, width: 300, height: 400 }) })
  const payload = { kind: 'fleet-pill', data: { editor: sourceEditor, pillId: 'shape:pill', pillType: 'label' } }
  return { chat, editor, target, payload, appliedFilters, appliedSends, events }
}

test('a registered inbox target commits to its own editor; no preview never becomes a canvas drop', () => {
  const preview = { shapeId: 'shape:inbox', activePaneRole: null, zoneRects: ZONE_RECTS,
    toPreview: [[['to', 'reader']]], fromPreview: [[['from', 'reader']]],
    replacePreview: [[['agent', 'reader']]], sendTargetsPreview: ['reader'],
    groupPreview: [[['to', 'reader']], [['from', 'reader']]] }
  const { chat, editor, target, payload, appliedFilters, appliedSends, events } = commitHarness(preview)
  assert.equal(target.accepts(payload), true)
  // Release point decides: TO/FROM centers commit their previews to the chat's
  // own editor even with no hover role published (fast release).
  target.drop(payload, ZONE_CENTER.to)
  assert.deepEqual([appliedFilters.at(-1)[0], appliedFilters.at(-1)[1], appliedFilters.at(-1)[2]],
    [editor, chat, preview.toPreview])
  target.drop(payload, ZONE_CENTER.from)
  assert.deepEqual([appliedFilters.at(-1)[0], appliedFilters.at(-1)[1], appliedFilters.at(-1)[2]],
    [editor, chat, preview.fromPreview])
  // Another chat's preview never commits here.
  preview.shapeId = 'shape:other'
  target.drop(payload, ZONE_CENTER.to)
  assert.equal(appliedFilters.length, 2)
  preview.shapeId = chat.id
  // Outside every zone refuses instead of guessing a role.
  target.drop(payload, { x: 5, y: 5 })
  assert.equal(appliedFilters.length, 2)
  assert.equal(appliedSends.length, 0)
  assert.equal(events.length, 2)
})

// Fast-release 5-zone contract: with hover unsettled (role null) or stale (a
// role from another zone), the release point alone decides. SEND commits
// SEND-only (never a `to` filter write); GROUP commits GROUP-union (never
// DM/replace); TO/FROM commit their filters without reset.
test('fast release resolves the release point across all five zones', () => {
  const preview = { shapeId: 'shape:inbox', activePaneRole: null, zoneRects: ZONE_RECTS,
    toPreview: [[['to', 'reader']]], fromPreview: [[['from', 'reader']]],
    replacePreview: [[['to', 'reader']], [['from', 'reader']]],
    sendTargetsPreview: ['reader', 'held'],
    groupPreview: [[['to', 'reader']], [['from', 'reader']], [['to', 'held']], [['from', 'held']]] }
  const { chat, editor, target, payload, appliedFilters, appliedSends, events } = commitHarness(preview)
  const drop = (zone, role) => {
    preview.activePaneRole = role
    target.drop(payload, ZONE_CENTER[zone])
  }
  // SEND, null and stale-'to': send-list applier only, filter stays quiet.
  for (const role of [null, 'to']) {
    const filtersBefore = appliedFilters.length
    drop('send', role)
    assert.deepEqual(appliedSends.at(-1).slice(0, 3), [editor, chat, ['reader', 'held']])
    assert.equal(appliedFilters.length, filtersBefore, `no filter write on SEND (role ${role})`)
    assert.equal(events.at(-1).type, 'send-targets-applied')
  }
  // GROUP, null and stale-'replace': union filter plus send-list reset.
  for (const role of [null, 'replace']) {
    drop('group', role)
    assert.deepEqual(appliedFilters.at(-1)[2], preview.groupPreview)
    assert.equal(appliedFilters.at(-1)[5]?.clearSendTargets, true, `GROUP resets (role ${role})`)
    assert.equal(events.at(-1).type, 'filter-applied')
  }
  // DM/replace: replace filter plus reset.
  preview.replacePreview = [[['dm', 'reader']]]
  preview.replaceTrafficMode = 'quiet'
  drop('replace', null)
  assert.deepEqual(appliedFilters.at(-1)[2], preview.replacePreview)
  assert.equal(appliedFilters.at(-1)[5]?.trafficMode, 'quiet')
  assert.equal(appliedFilters.at(-1)[5]?.clearSendTargets, true)
  // TO/FROM, stale foreign roles: their filters, no reset.
  drop('to', 'send')
  assert.deepEqual(appliedFilters.at(-1)[2], preview.toPreview)
  assert.equal(appliedFilters.at(-1)[5], undefined, 'TO leaves the send list alone')
  drop('from', 'group')
  assert.deepEqual(appliedFilters.at(-1)[2], preview.fromPreview)
  assert.equal(appliedFilters.at(-1)[5], undefined, 'FROM leaves the send list alone')
  assert.equal(appliedSends.length, 2)
  assert.equal(appliedFilters.length, 5)
  assert.equal(events.length, 7)
})

// R6 split commits route send-list, filter, and filter-plus-reset. Release
// point decides; the hovered role is ignored, so each drop lands on its own
// zone center with a foreign (stale) hover role set.
test('R6 split commits route send-list, filter, and filter-plus-reset', async () => {
  const mod = await import('../src/shapes/fleet-filter-drop-preview.ts')
  assert.equal(typeof mod.resolveDropCommit, 'function', 'exports resolveDropCommit')
  const preview = { shapeId: 'shape:inbox', activePaneRole: null, zoneRects: ZONE_RECTS,
    toPreview: [[['to', 'reader']]], fromPreview: [[['from', 'reader']]],
    replacePreview: [[['to', 'reader']], [['from', 'reader']]],
    sendTargetsPreview: ['reader', 'held'],
    groupPreview: [[['to', 'reader']], [['from', 'reader']], [['to', 'held']], [['from', 'held']]] }
  const { chat, editor, target, payload, appliedFilters, appliedSends, events } = commitHarness(preview)
  assert.equal(target.accepts(payload), true)
  // SEND: send-list applier only; the filter applier stays quiet.
  preview.activePaneRole = 'to' // stale: release point still wins
  target.drop(payload, ZONE_CENTER.send)
  assert.equal(appliedSends.length, 1, 'send list applied')
  assert.deepEqual(appliedSends[0].slice(0, 3), [editor, chat, ['reader', 'held']])
  assert.equal(appliedFilters.length, 0, 'no filter write on SEND')
  assert.equal(events[0].type, 'send-targets-applied')
  assert.equal(events[0].detail.chatId, chat.id)
  // GROUP/DM: filter applier with send-list reset.
  for (const [zone, role] of [['group', 'from'], ['replace', 'send']]) {
    preview.activePaneRole = role
    target.drop(payload, ZONE_CENTER[zone])
    assert.equal(appliedFilters.at(-1)[2], preview[`${zone}Preview`])
    assert.equal(appliedFilters.at(-1)[5]?.clearSendTargets, true, `${zone} resets the send list`)
  }
  // TO/FROM: filter applier without reset (explicit list untouched).
  for (const [zone, role] of [['to', 'group'], ['from', 'replace']]) {
    preview.activePaneRole = role
    target.drop(payload, ZONE_CENTER[zone])
    assert.equal(appliedFilters.at(-1)[2], preview[`${zone}Preview`])
    assert.equal(appliedFilters.at(-1)[5], undefined, `${zone} leaves the send list alone`)
  }
  assert.equal(appliedFilters.length, 4)
  assert.equal(appliedSends.length, 1)
  assert.equal(events.length, 5)
  assert.deepEqual(events.map(e => e.type), [
    'send-targets-applied', 'filter-applied', 'filter-applied', 'filter-applied', 'filter-applied',
  ])
})
