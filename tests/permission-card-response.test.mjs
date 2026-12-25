import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { renderChatLine } from '../src/fleet/chat-render.mjs'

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
