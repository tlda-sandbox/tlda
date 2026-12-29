import assert from 'node:assert/strict'
import test from 'node:test'
import { boxesOnCanvas, SHOW_DIFF_DIMMED, SlotHighlight } from '../src/columns/editsHighlight'
import { isSimple, nextEditsSlotIndex, rankedBy, splitOptions, stackRows, updatesBetween } from '../src/columns/editsSlots'
import type { PassageOption, PassageSlot } from '../src/columns/types'
import { renderChatLine } from '../src/fleet/chat-render.mjs'
import { parseCompareMessage } from '../src/fleet/compare-card.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'

// tldraw keeps the process alive.
test.after(() => { setTimeout(() => process.exit(), 200) })

const option = (option_id: string, extra: Partial<PassageOption> = {}): PassageOption => ({
  option_id, kind: 'proposal', label: option_id, source: option_id, readable: option_id, is_live: false, rankings: [], ...extra,
})
const slot = (options: PassageOption[]): PassageSlot => ({
  slot_id: 'slot_1', file: 'main.tex', line: 3, anchor_source: 'now', readable: 'now', context_before_readable: '', context_after_readable: '',
  stale: false, top_attribution: '', ordered_option_ids: options.map(o => o.option_id), options, rankings: [],
})
const live = option('live', { kind: 'live', label: 'In paper now', is_live: true })

test('one older version beside the paper reads as one line; a proposal or two versions open as a place', () => {
  assert.equal(isSimple(slot([live, option('v1', { kind: 'version', label: 'submitted · 76ee625' })])), true)
  assert.equal(isSimple(slot([live, option('p1')])), false)
  assert.equal(isSimple(slot([live, option('v1', { kind: 'version' }), option('v2', { kind: 'version' })])), false)
})

test("a writer's superseded drafts stay separate from active options and drop once their text is active", () => {
  const { live: found, others, superseded } = splitOptions(slot([option('p1', { superseded_by: 'p2' }), live, option('p2')]))
  assert.equal(found?.option_id, 'live')
  assert.deepEqual(others.map(o => o.option_id), ['p2'])
  assert.deepEqual(superseded.map(o => o.option_id), ['p1'])
  const sameAsLive = splitOptions(slot([option('p1', { source: live.source, superseded_by: 'p2' }), live, option('p2')]))
  assert.deepEqual(sameAsLive.superseded, [])
  assert.equal(isSimple(slot([live, option('v1', { kind: 'version' }), option('p1', { superseded_by: 'p2' })])), false)
})

test('who ranked an option is read off the votes, and nothing is said without votes', () => {
  assert.equal(rankedBy(option('p1')), '')
  assert.equal(rankedBy(option('p1', { rankings: [
    { voter_id: 'f:2', voter_name: 'cal', rank: 2 }, { voter_id: 'f:1', voter_name: 'ada', rank: 1 }, { voter_id: 'f:3', voter_name: 'ben', rank: 1 },
  ] })), '#1 by ada, ben · #2 by cal')
})

test('an open place counts what has arrived for it, and nothing when nothing has', () => {
  const shown = slot([live, option('p1')])
  assert.equal(updatesBetween(shown, structuredClone(shown)), 0)
  assert.equal(updatesBetween(shown, slot([live, option('p1'), option('p2'), option('p3')])), 2)
  assert.equal(updatesBetween(shown, slot([live, option('p1', { rankings: [{ voter_id: 'f:1', voter_name: 'ada', rank: 1 }] })])), 1)
  assert.equal(updatesBetween(shown, undefined), 1)
})

test('rows sit level with their passages and move down only as far as it takes not to meet', () => {
  const rows = stackRows([{ id: 'a', anchor: 100 }, { id: 'b', anchor: 110 }, { id: 'c', anchor: 400 }], { a: 50, b: 30, c: 20 }, 10, 0)
  assert.deepEqual(rows.map(({ id, top }) => [id, top]), [['a', 100], ['b', 160], ['c', 400]])
})

test('a row whose passage was not found follows the one before it', () => {
  const rows = stackRows([{ id: 'a', anchor: 300 }, { id: 'lost' }, { id: 'b', anchor: 50 }], { a: 20, lost: 20, b: 20 }, 10, 7)
  assert.deepEqual(rows.map(({ id, top }) => [id, top]), [['b', 50], ['a', 300], ['lost', 330]])
  assert.deepEqual(stackRows([{ id: 'lost' }], {}, 10, 7).map(row => row.top), [7])
})

// A page of 800 by 1035.29 at (0, 1100): the second page on the canvas.
const pages = [
  { shapeId: 'shape:p1', bounds: { x: 0, y: 0, w: 800, h: 1035.29 } },
  { shapeId: 'shape:p2', bounds: { x: 0, y: 1100, w: 800, h: 1035.29 } },
] as any
const targets = [{ texBase: 'main', first: 1, count: 2 }]

test('printed boxes land on their page of the canvas, the height of their type', () => {
  const editor = { getShape: () => undefined } as any
  const [rect] = boxesOnCanvas(editor, pages, targets, 'main', [{ page: 2, x: 0.25, w: 0.5, y: 0.5, h: 10 / 792 }])
  assert.equal(rect.page, 2)
  assert.equal(rect.x, 200)
  assert.equal(rect.w, 400)
  const size = 10 / 792 * 1035.29
  assert.ok(Math.abs(rect.y - (1100 + 0.5 * 1035.29 - 0.78 * size)) < 1e-6)
  assert.ok(Math.abs(rect.h - 1.04 * size) < 1e-6)
  assert.deepEqual(boxesOnCanvas(editor, pages, targets, 'supplement', [{ page: 1, x: 0, w: 1, y: 0.5, h: 0.01 }]), [], 'a document not on the canvas places nothing')
})

/** Just enough of an editor for the marks: a store of shapes, its remote-change scope, and after-create handlers. */
function fakeEditor() {
  const shapes = new Map<string, any>()
  const created: Array<(shape: any) => void> = []
  let remote = false
  const writes: Array<{ remote: boolean }> = []
  const editor = {
    shapes, writes,
    getShape: (id: string) => shapes.get(id),
    getCurrentPageShapes: () => [...shapes.values()],
    store: { mergeRemoteChanges: (fn: () => void) => { remote = true; try { fn() } finally { remote = false } } },
    run: (fn: () => void) => fn(),
    createShapes: (list: any[]) => { for (const shape of list) { shapes.set(shape.id, { opacity: 1, ...shape }); writes.push({ remote }); created.forEach(fn => fn(shapes.get(shape.id))) } },
    updateShapes: (list: any[]) => { for (const shape of list) { shapes.set(shape.id, { ...shapes.get(shape.id), ...shape }); writes.push({ remote }) } },
    deleteShapes: (ids: string[]) => { for (const id of ids) { shapes.delete(id); writes.push({ remote }) } },
    sideEffects: { registerAfterCreateHandler: (_: string, fn: (shape: any) => void) => { created.push(fn); return () => created.splice(created.indexOf(fn), 1) } },
    // A user's own Show diff arrives like this, not as a remote change.
    userCreates: (shape: any) => { shapes.set(shape.id, shape); created.forEach(fn => fn(shape)) },
  }
  return editor
}

test("marking a slot fades Show diff and puts it back, all in this tab only", async () => {
  const editor = fakeEditor()
  editor.shapes.set('shape:diff-a', { id: 'shape:diff-a', type: 'highlight', opacity: 0.5, meta: { diffTrigger: 'whole-doc:abc' } })
  editor.shapes.set('shape:note', { id: 'shape:note', type: 'highlight', opacity: 0.5, meta: {} })
  const mark = new SlotHighlight(editor as any, 'col-1')
  const rects = [{ page: 1, x: 100, y: 200, w: 300, h: 13 }, { page: 1, x: 100, y: 220, w: 120, h: 13 }]
  mark.show(rects, true)
  const marks = [...editor.shapes.values()].filter(shape => shape.meta?.editsSlotMark === 'col-1')
  assert.equal(marks.filter(shape => shape.type === 'highlight').length, 2, 'a band on each line')
  assert.equal(marks.filter(shape => shape.type === 'line').length, 1, 'one bracket for the page')
  assert.ok(marks.every(shape => shape.isLocked))
  assert.equal(editor.shapes.get('shape:diff-a').opacity, SHOW_DIFF_DIMMED)
  assert.equal(editor.shapes.get('shape:note').opacity, 0.5, "a reader's own highlight is left alone")

  // Show diff highlights arriving while the mark is on fade too.
  editor.userCreates({ id: 'shape:diff-b', type: 'highlight', opacity: 0.5, meta: { diffTrigger: 'whole-doc:abc' } })
  await new Promise(resolve => queueMicrotask(() => resolve(null)))
  assert.equal(editor.shapes.get('shape:diff-b').opacity, SHOW_DIFF_DIMMED)

  mark.clear()
  assert.equal([...editor.shapes.values()].filter(shape => shape.meta?.editsSlotMark).length, 0)
  assert.equal(editor.shapes.get('shape:diff-a').opacity, 0.5)
  assert.equal(editor.shapes.get('shape:diff-b').opacity, 0.5)
  assert.ok(editor.writes.every(write => write.remote), 'every write is applied as remote, so sync never sends it')
})

test('marking a slot with Show diff off leaves its highlights as they are', () => {
  const editor = fakeEditor()
  editor.shapes.set('shape:diff-a', { id: 'shape:diff-a', type: 'highlight', opacity: 0.5, meta: { diffTrigger: 'whole-doc:abc' } })
  const mark = new SlotHighlight(editor as any, 'col-1')
  mark.show([{ page: 1, x: 0, y: 0, w: 10, h: 10 }], false)
  assert.equal(editor.shapes.get('shape:diff-a').opacity, 0.5)
  mark.clear()
})

test('moving the mark to another slot replaces its shapes rather than adding to them', () => {
  const editor = fakeEditor()
  const mark = new SlotHighlight(editor as any, 'col-1')
  mark.show([{ page: 1, x: 0, y: 0, w: 10, h: 10 }, { page: 1, x: 0, y: 20, w: 10, h: 10 }, { page: 2, x: 0, y: 1200, w: 10, h: 10 }], false)
  assert.equal(editor.shapes.size, 5)
  mark.show([{ page: 1, x: 50, y: 500, w: 10, h: 10 }], false)
  assert.equal(editor.shapes.size, 2)
  mark.clear()
  assert.equal(editor.shapes.size, 0)
})

test('nextEditsSlotIndex jumps single slot, wraps around, and picks relative to viewport before focus', () => {
  assert.equal(nextEditsSlotIndex([], null, 1, 0), null)
  assert.equal(nextEditsSlotIndex([400], null, -1, 0), 0)
  assert.equal(nextEditsSlotIndex([400], null, 0, 0), 0)
  assert.equal(nextEditsSlotIndex([400], null, 1, 0), 0)

  const tops = [100, 600, 1200]
  // Focused slot steps cyclically in vertical order.
  assert.equal(nextEditsSlotIndex(tops, 0, 1, 100), 1)
  assert.equal(nextEditsSlotIndex(tops, 2, 1, 1200), 0)
  assert.equal(nextEditsSlotIndex(tops, 0, -1, 100), 2)
  assert.equal(nextEditsSlotIndex(tops, 1, 0, 1200), 1)

  // No focused slot yet: step relative to current viewport midpoint.
  assert.equal(nextEditsSlotIndex(tops, null, 1, 400), 1)
  assert.equal(nextEditsSlotIndex(tops, null, -1, 400), 0)
  assert.equal(nextEditsSlotIndex(tops, null, 0, 400), 1)
  assert.equal(nextEditsSlotIndex(tops, null, 1, 1500), 0)
  assert.equal(nextEditsSlotIndex(tops, null, -1, 50), 2)
})

test('compare() chat messages render as subtle cards for both new metadata and already-sent history', () => {
  const ctx = {
    agentLabel: (id: string) => id.replace('fleet:', ''),
    getNickClass: () => 'nick-agent-0',
    isHumanId: (id: string) => id === 'fleet:reader',
    getAgents: () => [{ id: 'fleet:writer', friendly_name: 'writer' }, { id: 'fleet:reader', friendly_name: 'reader', human: true }],
    getTasks: () => [],
    tldaToken: null,
    renderMarkdown: (escaped: string) => `<p>${escaped}</p>`,
    sendTargets: [],
  }

  // Already-sent historical proposal message (no metadata.compare): still cards cleanly.
  const legacyText = [
    '**`sections/method.tex`, line 67.** Drops the extra citation to save space. · [Open in Edits](/?project=demo-paper&edits=slot_abc)',
    '**Option, not in the paper** (~~cut~~)',
    '> We use a kernel norm ~~(Smith et al., 2013)~~.',
  ].join('\n\n')
  const legacyHtml = renderChatLine({
    type: 'chat',
    from: 'fleet:writer',
    recipients: ['fleet:reader'],
    text: legacyText,
    timestamp: '2026-01-01T12:00:00Z',
    _dbId: 101,
  }, ctx)
  assert.match(legacyHtml, /class="compare-card compare-card--proposed"/)
  assert.match(legacyHtml, /<span class="compare-card__badge">Proposed edit<\/span>/)
  assert.match(legacyHtml, /class="chat-link compare-card__open"/)
  assert.match(legacyHtml, /href="\/\?project=demo-paper&amp;edits=slot_abc"/)
  assert.match(legacyHtml, /<div class="compare-card__why"><p>Drops the extra citation to save space\.<\/p><\/div>/)

  // New applied edit carrying metadata.compare survives convertChatEvent allowlist.
  const appliedText = [
    '**`sections/method.tex`, line 12.** Tightened the opening sentence. · [Open in Edits](/?project=demo-paper&edits=slot_xyz)',
    '**Now** (**added**)',
    '> A clearer **opening** sentence.',
  ].join('\n\n')
  const converted = convertChatEvent({
    id: 102,
    type: 'chat',
    from_id: 'fleet:writer',
    recipients: ['fleet:reader'],
    text: appliedText,
    timestamp: '2026-01-01T12:05:00Z',
    metadata: {
      compare: {
        project: 'demo-paper',
        file: 'sections/method.tex',
        line: 12,
        edited: true,
        slot_id: 'slot_xyz',
        edits_href: '/?project=demo-paper&edits=slot_xyz',
      },
    },
  })
  assert.equal(converted.metadata?.compare?.edited, true)
  const appliedHtml = renderChatLine(converted, ctx)
  assert.match(appliedHtml, /class="compare-card compare-card--applied"/)
  assert.match(appliedHtml, /<span class="compare-card__badge">Applied edit<\/span>/)

  // Ordinary chat prose citing a file/line does not falsely render as a compare card.
  assert.equal(parseCompareMessage('**`sections/method.tex`, line 67.** Take a look at that paragraph.'), null)
  // Unsafe edits_href is stripped.
  const unsafe = parseCompareMessage(legacyText, { edited: false, edits_href: 'javascript:alert(1)' })
  assert.equal(unsafe?.editsHref, null)
})
