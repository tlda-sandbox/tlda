import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { alignPaperLeanEntryWithPassage, alignPaperLeanEntryWithPrinted, attachPaperLeanSourceClick, collapsePaperLeanLinks, jumpToPaperLeanEntry, showPaperLeanDependency } from '../src/paperLeanJump.ts'
import { getPaperLeanReturn, hasActivePaperLean, isPaperLeanShownOnCanvas, isPaperLeanVisible, registerPaperLeanEditor, returnPaperLeanBack, setPaperLeanReturn, setPaperLeanStackedHidden, setPaperLeanVisible, togglePaperLeanVisible } from '../src/paperLeanVisibility.ts'
import { htmlIframeElements, noteHtmlIframeLoaded } from '../src/htmlIframeRegistry.ts'
import type { ReadingEntry } from '../src/leanReading.ts'
import type { SvgPage } from '../src/loaders/types.ts'

const entry = (overrides: Partial<ReadingEntry> = {}): ReadingEntry => ({
  path: 'checks/Hypotheses.lean',
  sha256: '0'.repeat(64),
  file: 'estimator.tex',
  paperSha256: '1'.repeat(64),
  label: 'cor:two-way',
  part: '',
  startLine: 1,
  endLine: 10,
  paperLine: 190,
  y: 385,
  anchor: 'a',
  status: 'matched',
  ...overrides,
})

test('collapsePaperLeanLinks collapses repeated per-block entries for the same label into one checked link', () => {
  const entries = [
    entry({ path: 'checks/Hypotheses.lean', part: '(e)', startLine: 824, y: -16 }),
    entry({
      path: 'checks/Corollaries.lean', part: '', startLine: 35, y: 385,
      check: { status: 'checked', label: 'cor:two-way', name: 'corollary32', statement: 'True', assumes: [], admitted: false, part: null, error: null, toolchain: null, checkedRevision: null, checkedSha256: null, checkedAt: null, currentSha256: '0'.repeat(64), currentRevision: null },
    }),
    entry({ path: 'checks/Hypotheses.lean', part: '(d)', startLine: 839, y: 614 }),
    entry({ path: 'checks/Objects.lean', label: 'eq:twfe_exm', part: '', startLine: 10, y: 120 }),
  ]
  const points = [{ x: 700, y: -16 }, { x: 720, y: 385 }, { x: 740, y: 614 }, { x: 710, y: 120 }]
  const collapsed = collapsePaperLeanLinks(entries, points)
  assert.equal(collapsed.length, 2)
  assert.equal(collapsed[0].label, 'eq:twfe_exm')
  assert.equal(collapsed[1].label, 'cor:two-way')
  assert.equal(collapsed[1].count, 3)
  assert.equal(collapsed[1].checkStatus, 'checked')
  assert.equal(collapsed[1].entry.path, 'checks/Corollaries.lean')
  assert.deepEqual(collapsed[1].point, { x: 720, y: 385 })
})

test('only a visible Lean column can be framed, including when its entry loads later', async () => {
  const centered: Array<{ x: number; y: number }> = []
  const shapes = new Map<string, any>([
    ['shape:paper-p23', { id: 'shape:paper-p23', type: 'svg-page', x: 0, y: 23480, props: { w: 800, h: 1035 } }],
    ['shape:lean-p23', { id: 'shape:lean-p23', type: 'html-page', x: 848, y: 23480, props: { w: 800, h: 2026, url: '/docs/idio/manuscript-paper-lean/manuscript-p23.html' } }],
  ])
  // Nothing in the column folds: the entry's ancestors are plain blocks.
  const block = { tagName: 'DIV', parentElement: null }
  const heading = { style: { backgroundColor: '', transition: '', borderRadius: '' } }
  const anchorEl = {
    id: 'lean-label-cor-two-way',
    dataset: { leanLabel: 'cor:two-way', leanTarget: 'companion' },
    offsetTop: 420,
    offsetParent: null,
    parentElement: block,
    closest: () => heading,
  }
  const camera = new EventEmitter()
  let stopped = 0
  const editor: any = {
    once: camera.once.bind(camera),
    stopCameraAnimation() { stopped++; camera.emit('stop-camera-animation') },
    getCurrentPageShapes: () => [...shapes.values()],
    getShapePageBounds: (id: string) => {
      const s = shapes.get(id)
      return s ? { x: s.x, y: s.y, w: s.props.w, h: s.props.h } : null
    },
    getViewportPageBounds: () => ({ minX: -50, maxX: 900, w: 950, minY: 23200, maxY: 24500 }),
    centerOnPoint: (pt: { x: number; y: number }) => centered.push(pt),
  }
  const origWindow = globalThis.window
  ;(globalThis as any).window = { setTimeout: () => 0 }
  const unregister = registerPaperLeanEditor(editor, 'idio', [{
    shapeId: 'shape:lean-p23',
    paperPage: { target: 'manuscript', page: 23 },
    paperLeanEntries: [{ target: 'companion', label: 'cor:two-way' }],
  }] as SvgPage[])
  try {
    const missing = await jumpToPaperLeanEntry(editor, { target: 'manuscript', label: 'cor:two-way' })
    assert.equal(missing, false, 'equal labels in different targets do not share a destination')
    assert.equal(centered.length, 0)
    const citation = {
      target: 'companion',
      label: 'cor:two-way',
      paperShapeId: 'shape:paper-p23' as any,
      paperOffsetY: 385,
    }
    const errors: string[] = []
    const onError = (message: string) => errors.push(message)
    assert.equal(togglePaperLeanVisible('idio'), false)
    const hidden = jumpToPaperLeanEntry(editor, { ...citation, onError })
    assert.equal(centered.length, 0)
    assert.equal(await hidden, false)
    assert.equal(await alignPaperLeanEntryWithPassage(editor, { ...citation, passage: { y: 23865 }, onError }), false)
    assert.equal(await alignPaperLeanEntryWithPrinted(editor, { ...citation, page: 23, y: 385, onError }), false)
    assert.deepEqual(errors, Array(3).fill('The Paper ⇄ Lean column is hidden.'))
    assert.equal(isPaperLeanVisible('idio'), false)
    togglePaperLeanVisible('idio')
    const moved = jumpToPaperLeanEntry(editor, citation)
    assert.equal(centered.length, 1, 'the unloaded section is brought into view')
    togglePaperLeanVisible('idio')
    assert.equal(stopped, 1, 'hiding stops the unfinished pan')
    noteHtmlIframeLoaded('shape:lean-p23', {
      src: '/docs/idio/manuscript-paper-lean/manuscript-p23.html',
      contentDocument: { querySelectorAll: () => [anchorEl] },
    } as unknown as HTMLIFrameElement)
    assert.equal(await moved, false)
    assert.equal(isPaperLeanVisible('idio'), false)
    assert.equal(centered.length, 1, 'hiding before load cancels the second camera move')
    assert.equal(heading.style.backgroundColor, '')
    togglePaperLeanVisible('idio')
    assert.equal(await jumpToPaperLeanEntry(editor, citation), true)
    assert.equal(centered.length, 2, 'camera then frames the measured anchor')
    assert.equal(centered[1].y, 23962.5)
    assert.equal(heading.style.backgroundColor, 'rgba(255, 201, 64, 0.45)')
    camera.emit('stop-camera-animation')
    togglePaperLeanVisible('idio')
    assert.equal(stopped, 1, 'a later camera action is left alone')
  } finally {
    htmlIframeElements.delete('shape:lean-p23')
    setPaperLeanVisible('idio', true)
    unregister()
    ;(globalThis as any).window = origWindow
  }
})

test('attachPaperLeanSourceClick jumps on names and Uses chips and opens no Lean file', () => {
  const jumped: Array<[string, number, string, string]> = []
  const listeners = new Map<string, Function>()
  const doc: any = {
    addEventListener: (type: string, fn: Function) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  }
  const detach = attachPaperLeanSourceClick(
    doc,
    (target, page, label, fromLabel) => { jumped.push([target, page, label, fromLabel]) },
  )
  // A file:line written by an older build is inert: nothing opens it.
  let prevented = false
  listeners.get('click')!({
    button: 0, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
    target: { closest: (sel: string) => sel.includes('data-lean-file') ? ({ dataset: { leanFile: 'checks/Corollaries.lean', leanLine: '35' } }) : null },
    preventDefault: () => { prevented = true },
    stopImmediatePropagation: () => {},
  })
  assert.equal(prevented, false)
  assert.deepEqual(jumped, [])

  prevented = false
  listeners.get('click')!({
    button: 0, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
    target: { closest: (sel: string) => sel.includes('data-lean-jump-label') ? ({ dataset: { leanJumpLabel: 'as:dgp', leanJumpTarget: 'manuscript', leanJumpPage: '8', leanFrom: 'Theorem 3.1' } }) : null },
    preventDefault: () => { prevented = true },
    stopImmediatePropagation: () => {},
  })
  assert.equal(prevented, true)
  assert.deepEqual(jumped, [['manuscript', 8, 'as:dgp', 'Theorem 3.1']])
  detach()
  assert.equal(listeners.size, 0)
})

test('wide paper citations bring the declaration into view without moving the paper camera', async () => {
  const section = {
    shapeId: 'shape:wide-lean',
    paperPage: { target: 'main', page: 9 },
    paperLeanEntries: [{ target: 'main', label: 'setting:one' }],
  } as SvgPage
  const paperBounds = { x: 0, y: 1000, w: 800, h: 1000 }
  const leanBounds = { x: 1600, y: 3200, w: 800, h: 1200 }
  const editor = {
    getShapePageBounds: (id: string) => id === section.shapeId ? leanBounds : paperBounds,
    getViewportPageBounds: () => ({ minX: 0, maxX: 2000, w: 2000, minY: 1000, maxY: 1700, h: 700 }),
    centerOnPoint: () => assert.fail('the paper camera moved despite having room for the Lean column'),
  } as any
  const shifts: Array<{ dx: number; dy: number }> = []
  const unregister = registerPaperLeanEditor(editor, 'wide', [section], {
    minimumX: () => 848,
    moveBy(dx, dy) {
      if (dx || dy) shifts.push({ dx, dy })
      leanBounds.x += dx
      leanBounds.y += dy
      return true
    },
  })
  const heading = {
    offsetTop: 380,
    style: { backgroundColor: '', transition: '', borderRadius: '' },
    nextElementSibling: { offsetTop: 420, offsetHeight: 180, matches: (selector: string) => selector === 'pre' },
  }
  const anchor = {
    id: 'lean-label-setting-one',
    dataset: { leanLabel: 'setting:one', leanTarget: 'main' },
    parentElement: heading,
    closest: () => heading,
  }
  const originalWindow = globalThis.window
  ;(globalThis as any).window = { setTimeout: () => 0 }
  try {
    const citation = { target: 'main', label: 'setting:one', paperShapeId: 'shape:paper' as any, paperOffsetY: 200 }
    const jumping = jumpToPaperLeanEntry(editor, citation)
    assert.deepEqual(shifts, [{ dx: -400, dy: -2000 }], 'the unloaded page is brought into the visible side column')
    noteHtmlIframeLoaded(section.shapeId, {
      src: '/docs/wide/main-paper-lean/main-p9.html',
      contentDocument: { querySelectorAll: () => [anchor] },
    } as unknown as HTMLIFrameElement)
    assert.equal(await jumping, true)
    assert.deepEqual(shifts.at(-1), { dx: 0, dy: -420 }, 'the statement is aligned to the paper passage, its heading above')
    assert.equal(leanBounds.y + heading.nextElementSibling.offsetTop, 1200)
    assert.equal(await jumpToPaperLeanEntry(editor, citation), true)
    assert.equal(shifts.length, 2, 'a statement already level is highlighted in place')
  } finally {
    htmlIframeElements.delete(section.shapeId)
    unregister()
    ;(globalThis as any).window = originalWindow
  }
})

test('a dependency outside the main viewport opens in DocView and resolves its exact heading', async () => {
  const section = {
    shapeId: 'shape:dependency', paperPage: { target: 'main', page: 12 },
    paperLeanEntries: [{ target: 'main', label: 'as:dependency' }],
  } as SvgPage
  const panel = { id: 'shape:verification', type: 'fleet-docview', props: { mode: 'lean-verification' } } as any
  const updates: any[] = []
  const editor = {
    getShape: () => panel,
    run: (write: () => void) => write(),
    updateShape: (shape: unknown) => updates.push(shape),
    centerOnPoint: () => assert.fail('comparison moved the paper camera'),
  } as any
  const unregister = registerPaperLeanEditor(editor, 'verification', [section])
  try {
    const select = showPaperLeanDependency(editor, panel, 'main', 'as:dependency', assert.fail)
    assert.equal(updates[0].props.targetShapeId, section.shapeId, 'DocView mounts the offscreen section')
    assert.equal(updates[0].props.yTop, 0)
    const heading = { offsetTop: 450, textContent: 'Assumption 7' }
    const anchor = { id: 'lean-label-as-dependency', dataset: { leanLabel: 'as:dependency', leanTarget: 'main' }, closest: () => heading }
    noteHtmlIframeLoaded(section.shapeId, {
      src: '/docs/verification/main-paper-lean/main-p12.html',
      contentDocument: { querySelectorAll: () => [anchor] },
    } as unknown as HTMLIFrameElement)
    await select
    assert.deepEqual(updates.at(-1), {
      id: panel.id, type: panel.type,
      props: { targetShapeId: section.shapeId, label: 'as:dependency', yTop: 450, yBottom: 0, title: 'Assumption 7' },
    })
  } finally {
    htmlIframeElements.delete(section.shapeId)
    unregister()
  }
})

test('Paper ⇄ Lean local visibility toggles per project and returns back after Uses jump', () => {
  const project = 'idio-vis-test'
  const restoredCameras: Array<{ x: number; y: number; z: number }> = []
  const shapes = new Map<string, any>([
    ['shape:paper-p23', { id: 'shape:paper-p23', type: 'svg-page', x: 0, y: 23480, props: { w: 800, h: 1035 } }],
    ['shape:lean-p23', { id: 'shape:lean-p23', type: 'html-page', x: 848, y: 23480, props: { w: 800, h: 2026, url: '/docs/idio/manuscript-paper-lean/manuscript-p23.html' } }],
  ])
  const editor: any = {
    getCurrentPageShapes: () => [...shapes.values()],
    getShapePageBounds: () => ({ x: 0, y: 23480, w: 800, h: 1035 }),
    getViewportPageBounds: () => ({ minX: -50, maxX: 900, minY: 23200, maxY: 24500 }),
    centerOnPoint: () => {},
    setCamera: (cam: { x: number; y: number; z: number }) => restoredCameras.push(cam),
  }
  assert.equal(hasActivePaperLean(project), false)
  const unregister = registerPaperLeanEditor(editor, project)
  assert.equal(hasActivePaperLean(project), true)
  assert.equal(isPaperLeanVisible(project), true)
  assert.equal(togglePaperLeanVisible(project), false)
  assert.equal(isPaperLeanVisible(project), false)

  togglePaperLeanVisible(project)
  assert.equal(isPaperLeanVisible(project), true)

  // Recording a Uses jump return target restores the saved camera and clears the pill.
  setPaperLeanReturn(project, { label: 'Theorem 3.1', camera: { x: 40, y: -17000, z: 0.94 } })
  assert.equal(getPaperLeanReturn(project)?.label, 'Theorem 3.1')
  assert.equal(returnPaperLeanBack(project), true)
  assert.deepEqual(restoredCameras, [{ x: 40, y: -17000, z: 0.94 }])
  assert.equal(getPaperLeanReturn(project), null)

  setPaperLeanVisible(project, true)
  unregister()
  assert.equal(hasActivePaperLean(project), false)
})

test('a paper item the column has no entry for opens where the paper prints it, as a \\ref does, or says what is known', async () => {
  const { setNavigateToAnchor } = await import('../src/stores/anchorIndex.ts')
  const listeners = new Map<string, Function>()
  const doc: any = {
    addEventListener: (type: string, fn: Function) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  }
  const jumped: string[] = []
  const errors: string[] = []
  const detach = attachPaperLeanSourceClick(doc, (_target, _page, label) => { jumped.push(label) }, undefined, message => { errors.push(message) })
  const printed = { dataset: { paperLabel: 'eq:loss', paperTarget: 'manuscript', paperName: 'Eq. (A.3)', paperPage: '44' } }
  const click = () => {
    let prevented = false
    listeners.get('click')!({
      button: 0, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
      target: { closest: (sel: string) => sel.includes('data-paper-label') ? printed : null },
      preventDefault: () => { prevented = true },
      stopImmediatePropagation: () => {},
    })
    return prevented
  }
  try {
    // The paper's own navigator: the one a \ref click inside the paper uses.
    const navigated: Array<[string, string, string | undefined]> = []
    setNavigateToAnchor((anchor, title, target) => { navigated.push([anchor, title, target]); return true })
    assert.equal(click(), true)
    assert.deepEqual(navigated, [['eq:loss', 'eq:loss', 'manuscript']])
    assert.deepEqual(jumped, [], 'not a column jump')
    assert.deepEqual(errors, [])
    // The paper cannot resolve it: the toast carries what is known.
    setNavigateToAnchor(() => false)
    click()
    assert.match(errors.at(-1)!, /^Eq\. \(A\.3\) is printed on p\. 44 of manuscript; the paper on this canvas resolved no label eq:loss for manuscript \(at \d{4}-/)
    // No paper on the canvas at all.
    setNavigateToAnchor(null)
    click()
    assert.match(errors.at(-1)!, /^Eq\. \(A\.3\) is printed on p\. 44 of manuscript; no paper is open on this canvas to show it/)
  } finally {
    setNavigateToAnchor(null)
    detach()
  }
})

test('a rebuild leaves the Lean behind the tab the reader has in front', () => {
  const editor = {} as Parameters<typeof registerPaperLeanEditor>[0], project = 'lean-behind-a-tab'
  const rebuilt = registerPaperLeanEditor(editor, project)
  setPaperLeanStackedHidden(project, true)
  rebuilt()
  const closed = registerPaperLeanEditor(editor, project)
  assert.equal(isPaperLeanShownOnCanvas(project), false)
  setPaperLeanStackedHidden(project, false)
  closed()
})
