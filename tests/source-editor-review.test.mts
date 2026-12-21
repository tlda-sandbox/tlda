import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import { EditorView, showTooltip } from '@codemirror/view'
import { atom } from '@tldraw/state'
import type { PendingPaperReview } from '../src/sourceEditorJump.ts'

// The camera preference reads the per-tab URL at import.
Object.assign(globalThis, { window: { location: { href: 'https://example.org/?cameraLink=1' } } })
const { sourceReview, reviewMarks, reviewing, reviewPosition, reviewTarget, reviewFeedback, stepReview, trackReviewMarks } = await import('../src/shapes/source-editor-review.ts')

const content = 'This follows for free.'
const lines = [{ anchored: true as const, file: 'main.tex', line: 3, content, highlighted: true, hlStart: 13, hlEnd: 21 }]
const mark = { id: 'second', color: 'red', html: false, lines }
const start = EditorState.create({ doc: content + '\n\n' + content, extensions: sourceReview })

test('only visible suggestions in the checked snapshot keep their printed coordinates', async () => {
  const { paperSuggestions, currentSuggestion, dismissProse, proseResults } = await import('../src/shapes/source-editor-review.ts')
  const row = { filename: 'article-page-1.svg', sha256: 'a'.repeat(64), xStart: 70, xEnd: 90, y: 140 }
  const suggestion = { from: 13, to: 21, component: 'expo:chatty', reason: 'Aside', gutter: false, paper: [row] }
  const state = start.update({ selection: { anchor: 13 }, effects: [reviewing.of(true), proseResults.of([suggestion])] }).state
  assert.deepEqual(paperSuggestions(state), [{ ...row, color: '#edac23', gutter: false }])
  assert.deepEqual(paperSuggestions(state.update({ effects: reviewing.of(false) }).state), [])
  assert.deepEqual(paperSuggestions(state.update({ effects: dismissProse.of(null) }).state), [])
  const edited = state.update({ changes: { from: 0, insert: '📖 ' } }).state
  assert.equal(currentSuggestion(edited)?.from, 16)
  assert.deepEqual(paperSuggestions(edited), [])
})

test('prose suggestions and handwritten marks are separate even on identical words', async () => {
  const { currentSuggestion, dismissProse, proseResults, stepReview } = await import('../src/shapes/source-editor-review.ts')
  const suggestion = { from: 13, to: 21, component: 'expo:chatty', reason: 'Aside', gutter: false }
  let state = start.update({ effects: [reviewMarks.of([mark]), reviewing.of(true), proseResults.of([suggestion])] }).state
  const view = { get state() { return state }, dispatch(spec) { state = state.update(spec).state }, focus() {} }
  stepReview(view, 1)
  assert.equal(currentSuggestion(state)?.reason, 'Aside')
  assert.equal(state.selection.main.head, 13)
  stepReview(view, 1)
  assert.equal(state.selection.main.head, start.doc.line(3).from + 13)
  stepReview(view, -1)
  state = state.update({ effects: dismissProse.of(null) }).state
  assert.equal(currentSuggestion(state), undefined)
  state = state.update({ changes: { from: 0, insert: '📖 ' } }).state
  state = state.update({ effects: proseResults.of([{ ...suggestion, from: 16, to: 24 }]) }).state
  assert.equal(currentSuggestion(state), undefined)
  assert.deepEqual(glows(state), ['for free'])
  assert.equal(state.doc.toString(), '📖 ' + start.doc.toString())
})

test('a late detector response cannot paint a changed editor buffer', async () => {
  const { checkEditorProse } = await import('../src/shapes/source-editor-review.ts')
  let state = start
  const view = { get state() { return state }, dispatch() { assert.fail('stale detector results entered the editor') } }
  const pending = checkEditorProse(view, 'data:application/json,{}', new AbortController().signal)
  state = state.update({ changes: { from: 0, insert: 'Changed ' } }).state
  await pending
  await assert.rejects(checkEditorProse(view, 'data:application/json,{}', new AbortController().signal), /differs/)
})

test('loading a pending paper page requests placement only and keeps the source selection', async t => {
  const { checkEditorProse, paperSuggestions } = await import('../src/shapes/source-editor-review.ts')
  const { textDigest } = await import('../src/historyPageProof.ts')
  let state = start.update({ selection: { anchor: 13 }, effects: reviewing.of(true) }).state
  const view = { get state() { return state }, dispatch(spec) { state = state.update(spec).state } }
  const filename = 'article-page-6.svg'
  const pageSha256 = 'b'.repeat(64)
  const proof = { revision: 'a'.repeat(40), sha256: await textDigest(state.doc.toString()), paperBuild: 7 }
  const row = { filename, sha256: pageSha256, xStart: 70, xEnd: 90, y: 140 }
  const range = { from: 13, to: 21 }
  const suggestion = { ...range, component: 'expo:chatty', reason: 'Aside', gutter: false,
    pendingPaper: [{ ...range, filename }] }
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(init.method ?? 'GET')
    if (init.method !== 'POST') return Response.json({ ...proof, spans: [suggestion] })
    assert.deepEqual(JSON.parse(String(init.body)), { ...proof, filename, pageSha256, spans: [range] })
    return Response.json({ ...proof, spans: [{ ...range, paper: [row] }] })
  })
  let pending: PendingPaperReview | undefined
  const controller = new AbortController()
  await checkEditorProse(view, '/prose-review', controller.signal, value => { pending = value })
  assert.ok(pending)
  assert.deepEqual([...pending.pages], [filename])
  assert.deepEqual(paperSuggestions(state), [])
  await pending.place('article-page-5.svg', pageSha256)
  await pending.place(filename, pageSha256)
  await pending.place(filename, pageSha256)
  assert.deepEqual(requests, ['GET', 'POST'])
  assert.equal(state.selection.main.head, 13)
  assert.equal(reviewFeedback(state)?.total, 1)
  assert.deepEqual(paperSuggestions(state), [{ ...row, color: '#edac23', gutter: false }])
})

function glows(state: EditorState) {
  const result: string[] = []
  for (const set of state.facet(EditorView.decorations)) {
    if (typeof set !== 'function') set.between(0, state.doc.length, (a, b, decoration) => {
      if (decoration.spec.class === 'cm-review-mark') result.push(state.sliceDoc(a, b))
    })
  }
  return result
}

test('the second occurrence follows edits and stays put when another highlight arrives', () => {
  let state = start.update({ effects: reviewMarks.of([mark]) }).state
  assert.deepEqual(glows(state), [])
  state = state.update({ effects: reviewing.of(true) }).state
  assert.deepEqual(glows(state), ['for free'])
  assert.equal(reviewPosition(state, mark.id), state.doc.line(3).from + 13)
  state = state.update({ changes: { from: 0, insert: 'A new paragraph.\n\n' } }).state
  state = state.update({ effects: reviewMarks.of([mark, { ...mark, id: 'first' }]) }).state
  const pos = state.doc.line(5).from + 13
  assert.equal(reviewPosition(state, mark.id), pos)
  assert.equal(reviewPosition(state, 'first'), state.doc.line(3).from + 13)
  state = state.update({ changes: { from: pos, to: pos + 8 } }).state
  assert.equal(reviewPosition(state, mark.id), undefined)
  assert.deepEqual(glows(state), ['for free'])
  state = state.update({ effects: reviewing.of(false) }).state
  assert.deepEqual(glows(state), [])
})

test('Review uses the live stroke color through recoloring and theme changes without losing a mapped range', () => {
  const mode = atom('mode', 'light')
  let state = start.update({ effects: reviewing.of(true) }).state
  let shape = {
    id: mark.id, typeName: 'shape', type: 'highlight', props: { color: 'light-blue' },
    meta: { glowColor: 'red', sourceLines: lines },
  }
  let changed
  const stop = trackReviewMarks({
    getCurrentTheme: () => ({}), getColorMode: () => mode.get(),
    getCurrentPageShapes: () => [shape], isShapeHidden: () => false,
    store: { listen(fn) { changed = fn; return () => {} } },
  }, { dispatch(spec) { state = state.update(spec).state } }, 'paper', 'main.tex',
  s => mode.get() === 'dark' ? '#987abc' : s.props.color === 'light-blue' ? '#00f4ff' : 'color(display-p3 0.308 0.6632 0.9996)')
  function check(color: string, space: string) {
    const styles: string[] = []
    for (const set of state.facet(EditorView.decorations)) {
      if (typeof set !== 'function') set.between(0, state.doc.length, (_, __, d) => {
        if (d.spec.class === 'cm-review-mark') styles.push(d.spec.attributes.style)
      })
    }
    assert.equal(styles.length, 1)
    for (const alpha of [25, 40]) assert.ok(styles[0].includes(`color-mix(in ${space}, ${color} ${alpha}%, transparent)`))
  }
  try {
    check('#00f4ff', 'srgb')
    state = state.update({ changes: { from: 0, insert: 'Inserted above.\n' } }).state
    const before = shape
    shape = { ...shape, props: { color: 'blue' } }
    changed({ changes: { added: {}, removed: {}, updated: { second: [before, shape] } } })
    check('color(display-p3 0.308 0.6632 0.9996)', 'display-p3')
    mode.set('dark')
    check('#987abc', 'srgb')
    assert.equal(reviewPosition(state, mark.id), state.doc.line(4).from + 13)
  } finally { stop() }
})

test('a stale or ambiguous source span gets a line hint without painting arbitrary text', () => {
  for (const change of [{ ambiguous: true }, { content: 'Different words on this line' }, { hlEnd: 99 }]) {
    const value = { ...mark, lines: [{ ...lines[0], ...change }] }
    const state = start.update({ effects: [reviewing.of(true), reviewMarks.of([value])] }).state
    assert.equal(reviewPosition(state, mark.id), state.doc.line(3).from)
    assert.deepEqual(glows(state), [])
  }
})

test('a linked invitation waits for the right file and offsets and is forgotten on unlink', async () => {
  const { followReview } = await import('../src/shapes/source-editor-review.ts')
  const { dispatchSignalDirect, reviewLocation, getViewerId } = await import('../src/useYjsSync.ts')
  const { setCameraLinked } = await import('../src/cameraLink.ts')
  const jumps = []
  let receive = () => {}
  let current = [{ ...lines[0], file: 'earlier.tex' }]
  const follower = followReview({
    getShape: () => ({ type: 'highlight', id: mark.id, meta: { sourceLines: current } }),
    isShapeHidden: () => false,
    store: { listen(fn) { receive = fn; return () => { receive = () => {} } } },
  }, target => { jumps.push(target) })
  const invite = (timestamp, viewerId = 'another-tab') => dispatchSignalDirect('signal:review-highlight', {
    id: mark.id, location: reviewLocation(lines), timestamp, viewerId,
  })
  invite(1)
  assert.deepEqual(jumps, [])
  current = [{ ...lines[0], hlStart: 8 }]
  receive()
  assert.deepEqual(jumps, [])
  current = lines
  receive()
  receive()
  assert.deepEqual(jumps, [{ file: 'main.tex', line: 3, highlightId: mark.id, linked: true }])
  invite(2, getViewerId())
  current = []
  invite(3)
  setCameraLinked(false)
  current = lines
  invite(4)
  setCameraLinked(true)
  receive()
  assert.equal(jumps.length, 1)
  invite(5)
  assert.equal(jumps.length, 2)
  follower.dispose()
  invite(6)
  assert.equal(jumps.length, 2)
})

test('fresh local ink follows only in visible Review, even without linked cameras', async () => {
  const { followReview } = await import('../src/shapes/source-editor-review.ts')
  Object.assign(window, { __TLDA_CONFIG__: { database: {}, store: {} } })
  const { registerBrowserSourceEditor, visibleReviewEditor } = await import('../src/sourceEditorJump.ts')
  const followFreshHighlight = (project: string, id: string, location: string) =>
    visibleReviewEditor(project)?.follow?.(id, location)
  const { reviewLocation, dispatchSignalDirect } = await import('../src/useYjsSync.ts')
  const { setCameraLinked } = await import('../src/cameraLink.ts')
  const jumps: unknown[] = []
  const misses: string[] = []
  let saving = false, visible = false
  const follower = followReview({
    getShape: id => ({ type: 'highlight', id, meta: {
      sourceLines: id === 'ambiguous' ? [{ ...lines[0], ambiguous: true }] : lines, highlightText: 'repeated words',
    } }),
    isShapeHidden: () => false, store: { listen: () => () => {} },
  }, target => {
    if (saving) return 'defer'
    jumps.push(target)
  }, passage => misses.push(passage))
  const editor = { projectName: () => 'paper', onScreen: () => true, jump: () => assert.fail('explicit jump') }
  const closePlain = registerBrowserSourceEditor(editor)
  const closeReview = registerBrowserSourceEditor({ ...editor, onScreen: () => visible, follow: follower.local })
  const location = reviewLocation(lines)
  setCameraLinked(false)
  try {
    followFreshHighlight('paper', 'offscreen', location)
    visible = true
    followFreshHighlight('other', 'wrong-project', location)
    followFreshHighlight('paper', 'ambiguous', location)
    assert.deepEqual(misses, ['repeated words'])
    dispatchSignalDirect('signal:review-highlight', { id: 'remote', location, viewerId: 'other', timestamp: 6 })
    assert.deepEqual(jumps, [])
    saving = true
    followFreshHighlight('paper', 'old', location)
    followFreshHighlight('paper', 'fresh', location)
    assert.deepEqual(jumps, [])
    saving = false
    follower.retry()
    follower.retry()
    assert.deepEqual(jumps, [{ file: 'main.tex', line: 3, highlightId: 'fresh', linked: true }])
    closeReview()
    followFreshHighlight('paper', 'plain', location)
    assert.equal(jumps.length, 1)
  } finally {
    closeReview()
    closePlain()
    follower.dispose()
    setCameraLinked(true)
  }
})

test('only the latest linked mark survives a save, and moving on cancels it', async () => {
  const { followReview } = await import('../src/shapes/source-editor-review.ts')
  const { dispatchSignalDirect, reviewLocation } = await import('../src/useYjsSync.ts')
  const { setCameraLinked } = await import('../src/cameraLink.ts')
  const jumps: string[] = []
  let saving = true, detached = false
  const follower = followReview({
    getShape: id => ({ type: 'highlight', id, meta: { sourceLines: lines, sourceDetached: detached } }),
    isShapeHidden: () => false, store: { listen: () => () => {} },
  }, target => {
    if (saving) return 'defer'
    jumps.push(target.highlightId!)
  })
  const invite = (id: string, timestamp: number) => dispatchSignalDirect('signal:review-highlight', {
    id, location: reviewLocation(lines), timestamp, viewerId: 'remote',
  })
  invite('A', 7)
  invite('B', 8)
  assert.deepEqual(jumps, [])
  saving = false
  follower.retry()
  follower.retry()
  assert.deepEqual(jumps, ['B'])
  let timestamp = 9
  for (const cancel of [follower.cancel, () => { setCameraLinked(false); setCameraLinked(true) },
    () => { detached = true }, follower.dispose]) {
    saving = true
    detached = false
    invite('A', timestamp++)
    cancel()
    saving = false
    follower.retry()
    assert.deepEqual(jumps, ['B'])
  }
})

test('a late spoken comment follows its mark without moving the cursor and clears on a silent mark', () => {
  const silent = { ...mark, id: 'first', lines: [{ ...lines[0], line: 1 }] }
  let state = start.update({ effects: [reviewMarks.of([silent, mark]), reviewing.of(true), reviewTarget.of(mark.id)] }).state
  const view = { get state() { return state }, dispatch(spec) { state = state.update(spec).state }, focus() {} }
  const note = () => reviewFeedback(state)?.note
  assert.equal(note(), undefined)
  const spoken = { ...mark, comment: 'Please check the wording.' }
  view.dispatch({ effects: reviewMarks.of([silent, spoken]) })
  assert.equal(state.facet(showTooltip).find(Boolean), undefined)
  assert.equal(note(), spoken.comment)
  assert.equal(reviewFeedback(state)?.position, 2)
  assert.equal(state.selection.main.head, 0)
  stepReview(view, -1)
  assert.equal(state.selection.main.head, 13)
  assert.equal(note(), undefined)
  view.dispatch({ effects: reviewMarks.of([silent, { ...spoken, comment: 'More detail.' }]) })
  assert.equal(note(), undefined)
  stepReview(view, 1)
  assert.equal(note(), 'More detail.')
  const anchor = state.selection.main.head
  view.dispatch({ changes: { from: anchor, insert: 'a' }, selection: { anchor: anchor + 1 } })
  assert.equal(note(), 'More detail.')
  view.dispatch({ effects: reviewing.of(false) })
  assert.equal(reviewFeedback(state), null)
})

test('navigation reaches both a voice note and a suggestion starting on the same word', async () => {
  const { proseResults, dismissProse } = await import('../src/shapes/source-editor-review.ts')
  const from = start.doc.line(3).from + 13
  let state = start.update({ effects: [reviewing.of(true), reviewMarks.of([{ ...mark, comment: 'Check this' }]),
    proseResults.of([{ from, to: from + 8, component: 'proof', reason: 'Aside', gutter: false }])] }).state
  const view = { get state() { return state }, dispatch(spec) { state = state.update(spec).state }, focus() {} }
  stepReview(view, 1)
  assert.deepEqual(reviewFeedback(state), { position: 1, total: 2, note: 'Check this', reason: undefined })
  stepReview(view, 1)
  assert.deepEqual(reviewFeedback(state), { position: 2, total: 2, note: undefined, reason: 'Aside' })
  stepReview(view, -1)
  assert.equal(reviewFeedback(state)?.position, 1)
  stepReview(view, -1)
  assert.equal(reviewFeedback(state)?.position, 2)
  view.dispatch({ effects: dismissProse.of(null) })
  assert.deepEqual(reviewFeedback(state), { position: 1, total: 1, note: 'Check this', reason: undefined })
})
