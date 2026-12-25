import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { renderChatLine, workspaceTerminalTarget } from '../src/fleet/chat-render.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { createChatAgentsSnapshotStore } from '../src/fleet/chat-agent-signature.ts'
import { CLAUDE_WORKSPACE_ATTENTION } from '../shared/terminal-input-policy.mjs'

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} }
globalThis.window ??= {
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() { return true },
  location: { search: '', href: 'http://localhost/', origin: 'http://localhost', pathname: '/' },
  localStorage: globalThis.localStorage,
  __TLDA_CONFIG__: {
    database: { http: 'http://localhost:8000', ws: 'ws://localhost:8000' },
    store: { http: 'http://localhost:8000', ws: 'ws://localhost:8000' },
    licenseKey: '',
    pages: 'http://localhost:8000',
  },
}
const { upsertFleetEvent, patchFleetEventInStores, getFleetEvents } = await import('../src/fleet/fleet-data.ts')

function makeCtx() {
  return {
    agentLabel: id => id,
    getNickClass: () => 'nick-agent',
    agentNameTitle: () => '',
    agentLaunchWarningIcon: () => '',
    isHumanId: () => false,
    renderMarkdown: s => s,
    esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    viewerIsHuman: true,
  }
}

test('permission card hides non-chosen button and shifts card class on approve/deny', () => {
  const base = {
    _evType: 'terminal_attention',
    _dbId: 991001,
    from: 'fleet:50b6b99c',
    _agentLabel: 'lean-ui-opus',
    _reason: 'permission prompt: Bash(ls)',
    _snippet: 'Bash(ls)',
    timestamp: '2026-12-08T03:34:59.000Z',
  }
  const ctx = makeCtx()

  const pending = renderChatLine(base, ctx)
  assert.match(pending, /class="lc-approve-btn"/)
  assert.match(pending, /class="lc-deny-btn"/)
  assert.doesNotMatch(pending, /lc-approved|lc-rejected/)

  const approved = renderChatLine({ ...base, _promptResponse: 'approved' }, ctx)
  assert.match(approved, /lc-responded lc-approved/)
  assert.match(approved, /class="lc-approve-btn"[^>]*disabled/)
  assert.doesNotMatch(approved, /class="lc-deny-btn"/)

  const rejected = renderChatLine({ ...base, _promptResponse: 'rejected' }, ctx)
  assert.match(rejected, /lc-responded lc-rejected/)
  assert.match(rejected, /class="lc-deny-btn"[^>]*disabled/)
  assert.doesNotMatch(rejected, /class="lc-approve-btn"/)
})

test('patchFleetEventInStores merges metadata instead of clobbering reason/snippet', () => {
  upsertFleetEvent({
    _dbId: 991002,
    _evType: 'terminal_attention',
    from: 'fleet:50b6b99c',
    metadata: { reason: 'permission prompt: Bash(ls)', snippet: 'Bash(ls)' },
  })
  const patched = patchFleetEventInStores('991002', {
    _promptResponse: 'approved',
    metadata: { approvedAt: '2026-12-08T03:45:00.000Z' },
  })
  assert.ok(patched >= 1)
  const stored = getFleetEvents().find(e => e._dbId === 991002)
  assert.equal(stored?._promptResponse, 'approved')
  assert.equal(stored?.metadata?.reason, 'permission prompt: Bash(ls)')
  assert.equal(stored?.metadata?.snippet, 'Bash(ls)')
  assert.equal(stored?.metadata?.approvedAt, '2026-12-08T03:45:00.000Z')
})

test('FleetChatShape msgLineCache key invalidates on _promptResponse changes', () => {
  const src = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  assert.match(src, /renderM\._promptResponse \|\| ''/)
})

const owner = 'fleet:owner'
const launch = {
  id: 42, type: 'terminal_attention', from: 'fleet:1234abcd', recipients: [owner, 'fleet:listener'],
  timestamp: '2026-12-08T03:34:59.000Z',
  metadata: {
    addressed_to: [owner], reason: CLAUDE_WORKSPACE_ATTENTION, agentId: 'fleet:1234abcd',
    agentLabel: '<writer>', snippet: 'private question',
  },
}

test('a workspace observation opens only the original launch for the addressed owner, even before a roster row', () => {
  for (const metadata of [launch.metadata, JSON.stringify(launch.metadata)]) {
    const m = convertChatEvent({ ...launch, metadata })
    const ctx = { ...makeCtx(), workspaceViewerId: owner }
    assert.deepEqual(workspaceTerminalTarget(m, owner), {
      agentId: launch.from, workspaceEventId: launch.id, label: launch.metadata.agentLabel,
    })
    const html = renderChatLine(m, ctx)
    assert.match(html, /&lt;writer&gt; · Claude asked about workspace trust/)
    assert.match(html, /<button .*Open terminal/)
    assert.doesNotMatch(html, /private question|lc-terminal-card|lc-approve|lc-deny|<writer>/)
    for (const overrides of [{ workspaceViewerId: null }, { workspaceViewerId: 'fleet:listener' }, { viewerIsHuman: false }]) {
      assert.doesNotMatch(renderChatLine(m, { ...ctx, ...overrides }), /<button/)
    }
    for (const patch of [{ addressed_to: [] }, { _dbId: 0 }, { from: 'writer' }, { _promptResponse: 'approved' }]) {
      assert.equal(workspaceTerminalTarget({ ...m, ...patch }, owner), null)
    }
    const other = { ...m, _reason: 'Ordinary terminal request' }
    assert.equal(workspaceTerminalTarget(other, owner), null)
    assert.match(renderChatLine(other, ctx), /lc-terminal-card/)
  }
})

test('a late login or retirement leaves only the dated observation, even if the display name is reused', () => {
  const m = convertChatEvent(launch)
  const shell = { id: m.from, friendly_name: m._agentLabel, metadata: { shell: true } }
  const store = createChatAgentsSnapshotStore()
  store.update([shell])
  assert.ok(workspaceTerminalTarget(m, owner, shell))
  const joined = { ...shell, metadata: {} }
  assert.equal(store.update([joined]).changed, true)
  for (const agent of [joined, { ...shell, dead: true }, { ...shell, human: true }, { ...shell, id: 'fleet:replacement' }]) {
    assert.equal(workspaceTerminalTarget(m, owner, agent), null)
    const html = renderChatLine(m, { ...makeCtx(), workspaceViewerId: owner, agentById: () => agent })
    assert.match(html, /asked about workspace trust/)
    assert.doesNotMatch(html, /<button|Open terminal/)
  }
})

test('a question met while waking opens for its owner though the agent had logged in', () => {
  const waking = convertChatEvent({ ...launch, metadata: { ...launch.metadata, workspaceWaking: true } })
  const agent = { id: waking.from, friendly_name: waking._agentLabel, metadata: {} }
  assert.ok(workspaceTerminalTarget(waking, owner, agent))
  assert.match(renderChatLine(waking, { ...makeCtx(), workspaceViewerId: owner, agentById: () => agent }), /<button .*Open terminal/)
  assert.equal(workspaceTerminalTarget(waking, 'fleet:listener', agent), null)
  assert.equal(workspaceTerminalTarget(waking, owner, { ...agent, dead: true }), null)
})

test('the workspace socket requires writable receipts and accepts only explicit navigation keys', async t => {
  const { openTerminalTransport, workspaceTerminalAccess } = await import('../src/fleet/terminal-transport.ts')
  const original = globalThis.WebSocket
  t.after(() => { globalThis.WebSocket = original })
  const frames = []
  let socket
  globalThis.WebSocket = class {
    static OPEN = 1
    readyState = 1
    constructor(url) { this.url = new URL(url); socket = this }
    receive(frame) { this.onmessage({ data: JSON.stringify(frame) }) }
    send(raw) { frames.push(JSON.parse(raw)) }
    close() { this.readyState = 3; this.onclose({}) }
  }
  const transport = openTerminalTransport({ agentId: launch.from, workspaceEventId: launch.id })
  assert.equal(socket.url.searchParams.get('agent'), launch.from)
  assert.equal(socket.url.searchParams.get('workspaceEventId'), '42')
  await assert.rejects(transport.inputWithReceipt('\r'))
  for (const [capabilities, expected] of [
    [{ terminalInputAllowed: false, inputReceipts: true }, 'read-only'],
    [{ terminalInputAllowed: true }, 'connecting'],
    [{ terminalInputAllowed: true, inputReceipts: true }, 'writable'],
  ]) {
    socket.receive({ type: 'capabilities', capabilities })
    assert.equal(workspaceTerminalAccess(capabilities), expected)
    if (expected !== 'writable') await assert.rejects(transport.inputWithReceipt('\r'))
  }
  assert.equal(transport.input('\r'), false)
  assert.equal(transport.resize(10, 10), false)
  await assert.rejects(transport.submit('command'))
  for (const data of ['y', 'n', '\x03', '\x1b', '\n', '\r\r', '\x1b[A\r']) {
    await assert.rejects(transport.inputWithReceipt(data))
  }
  assert.deepEqual(frames, [])
  for (const data of ['\x1b[A', '\x1b[B', '\r']) {
    const result = transport.inputWithReceipt(data)
    const frame = frames.at(-1)
    assert.equal(frame.type, 'input')
    assert.equal(frame.data, data)
    assert.equal(frame.receipt, true)
    assert.equal(frame.fleet_operation.destination, launch.from)
    socket.receive({ id: frame.operation_id, result: { ok: true } })
    assert.equal(await result, true)
  }
  const refused = transport.inputWithReceipt('\r')
  socket.receive({ id: frames.at(-1).operation_id, error: 'The original workspace question is no longer active.' })
  await assert.rejects(refused, /original workspace question is no longer active/)
  const unanswered = transport.inputWithReceipt('\r')
  transport.close()
  await assert.rejects(unanswered, /outcome unknown/)
  await assert.rejects(transport.inputWithReceipt('\r'))
  assert.equal(frames.length, 5)
  const normal = openTerminalTransport({ agentId: 'fleet:other' })
  assert.equal(socket.url.searchParams.has('workspaceEventId'), false)
  assert.equal(normal.input('ordinary'), true)
  assert.equal(frames.at(-1).data, 'ordinary')
  normal.close()
})
