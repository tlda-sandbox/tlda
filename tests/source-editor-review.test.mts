import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { atom } from '@tldraw/state'

// The camera preference reads the per-tab URL at import.
Object.assign(globalThis, { window: { location: { href: 'https://example.org/?cameraLink=1' } } })
const { sourceReview, reviewMarks, reviewing, reviewPosition, trackReviewMarks } = await import('../src/shapes/source-editor-review.ts')

const content = 'This follows for free.'
const lines = [{ anchored: true as const, file: 'main.tex', line: 3, content, highlighted: true, hlStart: 13, hlEnd: 21 }]
const mark = { id: 'second', color: 'red', html: false, lines }
const start = EditorState.create({ doc: content + '\n\n' + content, extensions: sourceReview })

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
  const stop = followReview({
    getShape: () => ({ type: 'highlight', id: mark.id, meta: { sourceLines: current } }),
    isShapeHidden: () => false,
    store: { listen(fn) { receive = fn; return () => { receive = () => {} } } },
  }, target => jumps.push(target))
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
  stop()
  invite(6)
  assert.equal(jumps.length, 2)
})
