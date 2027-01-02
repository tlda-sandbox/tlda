import assert from 'node:assert/strict'
import test from 'node:test'

const { adaptiveInnerColumnWidth, fitPanelOnScreen, fitPanelOpening, projectedDocumentSpan } = await import('../src/shapes/fleet-layout-sizing.ts')
const { planFleetLayoutShapes } = await import('../src/shapes/fleet-layout-plan.ts')
const { readingEdge, showBesideColumn } = await import('../src/paperReadingWidth.ts')

test('a right HUD frames Lean while visible and the paper when Lean is hidden', () => {
  const start = { x: 240, y: 40, z: 1 }
  let camera = start
  const editor = {
    getCamera: () => camera,
    setCamera: next => { camera = next },
    getContainer: () => null,
    getViewportScreenBounds: () => ({ minX: 62, maxX: 1280 }),
  }
  const view = { edges: { left: 240, right: 1888 }, paperRight: 1040, leanLeft: 1088 }
  assert.equal(readingEdge(editor, view, 'left'), view.paperRight)
  const right = readingEdge(editor, view, 'right')
  assert.equal(right, view.leanLeft)
  const outer = view.edges.right + 34 + 381
  showBesideColumn(editor, 'right', outer, right)
  const dx = camera.x - start.x
  assert.equal(outer + dx, 1280)
  assert.equal(view.leanLeft + dx, 65)
  assert.deepEqual([camera.y, camera.z], [start.y, start.z])
  const paper = { edges: { left: 240, right: 1040 }, paperRight: 1040, leanLeft: null }
  assert.equal(readingEdge(editor, paper, 'right'), paper.edges.left)
})

test('a new panel fills the opening above a resized editor, leaving the column gap', () => {
  const free = { x: 531, y: 104, w: 400, h: 600 }
  const editor = { x: 528, y: 480, w: 504, h: 250 }
  const neighbor = { x: 266, y: 100, w: 252, h: 239 }
  const preview = (panels, strength = 14) => fitPanelOpening(free, free, panels, 10, strength, 100, 730)
  assert.deepEqual(preview([editor, neighbor]), { x: 528, y: 100, w: 504, h: 370 })
  assert.deepEqual(preview([editor, neighbor], 0), free)
  assert.deepEqual(preview([neighbor]), { x: 528, y: 100, w: 400, h: 239 })
  assert.deepEqual(preview([neighbor, editor, { ...free, w: 300, h: 240 }]), free)
})

test('a new panel matches the full side of its neighbor within snapping distance', () => {
  const panel = { x: 400, y: 100, w: 424, h: 404 }
  const preview = (x, y, strength = 14) => fitPanelOpening(
    { x: x + 200, y: y + 300 }, { x, y, w: 400, h: 600 }, [panel], 10, strength, 100, 730)
  assert.deepEqual(preview(840, 113), { x: 834, y: 100, w: 400, h: 404 })
  assert.deepEqual(preview(-4, -90), { x: -10, y: 100, w: 400, h: 404 })
  assert.deepEqual(preview(820, 236), { x: 834, y: 100, w: 400, h: 404 })
  assert.equal(preview(849, 113).x, 849)
  assert.equal(preview(840, 580).x, 840)
  assert.deepEqual(preview(840, 113, 0), { x: 840, y: 113, w: 400, h: 600 })
  // When the column has no room to fit a slot, use its top or bottom edge.
  assert.deepEqual(preview(407, -515), { x: 400, y: -510, w: 400, h: 600 })
  assert.deepEqual(preview(431, 524), { x: 424, y: 514, w: 400, h: 600 })
})

test('a new chat at either end of a row takes the neighboring panel’s width and height', () => {
  const neighbor = { x: 500, y: 150, w: 480, h: 210, matchSize: true }
  const preview = (x, panels = [neighbor]) => {
    const free = { x, y: 173, w: 290, h: 250 }
    return fitPanelOpening({ x: x + 145, y: 298 }, free, panels, 10, 14, 100, 730)
  }
  assert.deepEqual(preview(996), { x: 990, y: 150, w: 480, h: 210 })
  assert.deepEqual(preview(194), { x: 10, y: 150, w: 480, h: 210 })
  assert.deepEqual(preview(1010), { x: 1010, y: 173, w: 290, h: 250 })
  const blocker = { x: 1310, y: 160, w: 110, h: 185 }
  assert.deepEqual(preview(996, [neighbor, blocker]), { x: 990, y: 150, w: 290, h: 210 })
})

test('a side snap spans the adjoining stack, stops at a break and leaves occupied space alone', () => {
  const upper = { x: 300, y: 90, w: 340, h: 240 }
  const lower = { ...upper, y: 340, h: 380 }
  const distant = { ...upper, y: 1000 }
  const free = { x: 650, y: 410, w: 400, h: 240 }
  const beside = panels => fitPanelOpening({ x: 850, y: 530 }, free, panels, 10, 14, 100, 730)
  assert.deepEqual(beside([lower, distant, upper]), { ...free, y: 90, h: 630 })
  // A wider existing panel intrudes into the top of the proposed column.
  assert.deepEqual(beside([lower, upper, { x: 990, y: 85, w: 200, h: 235 }]), free)
})

test('a slot between two panels keeps both gaps and respects the measured column edges', () => {
  const top = { x: 75, y: 90, w: 424, h: 120 }
  const bottom = { ...top, y: 520 }
  const free = { x: 45, y: 100, w: 400, h: 600 }
  assert.deepEqual(fitPanelOpening({ x: 245, y: 400 }, free, [top, bottom], 10, 14, 100, 730),
    { x: 75, y: 220, w: 424, h: 290 })
})

test('inner column keeps its preferred width when document and column fit', () => {
  assert.equal(adaptiveInnerColumnWidth({
    viewportWidth: 1600,
    documentWidth: 800,
    marginGap: 40,
    preferredWidth: 560,
    minimumWidth: 175,
  }), 560)
})

test('inner column narrows within its aspect range to share the viewport', () => {
  assert.equal(adaptiveInnerColumnWidth({
    viewportWidth: 1200,
    documentWidth: 800,
    marginGap: 40,
    preferredWidth: 560,
    minimumWidth: 175,
  }), 360)
})

test('realized width follows the projected document span rather than canonical page width', () => {
  const input = {
    viewportWidth: 1200,
    marginGap: 40,
    preferredWidth: 560,
    minimumWidth: 175,
  }
  assert.equal(adaptiveInnerColumnWidth({ ...input, documentWidth: 700 }), 460)
  assert.equal(adaptiveInnerColumnWidth({ ...input, documentWidth: 900 }), 260)
})

test('projected document geometry changes the realized inner-column width', () => {
  const bounds = {
    minLeft: 100,
    minTop: 0,
    maxRight: 900,
    maxBottom: 1000,
  }
  const realizedForScale = scale => adaptiveInnerColumnWidth({
    viewportWidth: 1200,
    documentWidth: projectedDocumentSpan(
      point => ({ x: point.x * scale, y: point.y * scale }),
      bounds,
      'x',
    ),
    marginGap: 42,
    preferredWidth: 560,
    minimumWidth: 175,
  })

  assert.equal(realizedForScale(0.875), 458)
  assert.equal(realizedForScale(1.125), 258)
})

test('below its minimum aspect the column keeps normal geometry for one-at-a-time access', () => {
  assert.equal(adaptiveInnerColumnWidth({
    viewportWidth: 950,
    documentWidth: 800,
    marginGap: 40,
    preferredWidth: 560,
    minimumWidth: 175,
  }), 560)
})

test('three-column layout adapts only the document-facing normal column', () => {
  const plan = planFleetLayoutShapes({
    variant: '3-col',
    myId: 'fleet:self',
    myDevice: 'device',
    anchorX: 0,
    anchorY: 0,
    docMaxRight: 800,
    flowAxis: 'y',
    dx: 0,
    gap: 10,
    leftW: 200,
    columnW: 500,
    innerColumnW: 300,
    marginGap: 40,
    totalH: 700,
    agentsH: 280,
    searchH: 410,
    rightChatH: 525,
    docviewH: 165,
    viewport: { w: 1200, h: 1000 },
    makeSlotId: slot => slot,
    filters: [[], [], [], []],
  })

  const outer = plan.shapes.find(shape => shape.id === 'chat-0')
  const innerChat = plan.shapes.find(shape => shape.id === 'chat-1')
  const innerDoc = plan.shapes.find(shape => shape.id === 'docview')
  assert.equal(outer?.props.w, 500)
  assert.equal(innerChat?.props.w, 300)
  assert.equal(innerDoc?.props.w, 300)
  assert.equal(outer?.props.h, 700)
})

test('two-margin layout leaves the far column at configured width', () => {
  const plan = planFleetLayoutShapes({
    variant: 'both-margins',
    myId: 'fleet:self',
    myDevice: 'device',
    anchorX: 0,
    anchorY: 0,
    docMaxRight: 800,
    flowAxis: 'y',
    dx: 0,
    gap: 10,
    leftW: 200,
    columnW: 500,
    innerColumnW: 300,
    marginGap: 40,
    totalH: 700,
    agentsH: 280,
    searchH: 410,
    rightChatH: 525,
    docviewH: 165,
    viewport: { w: 1200, h: 1000 },
    makeSlotId: slot => slot,
    filters: [[], [], [], []],
  })

  // The near column is the inner column, so it is innerColumnW like every other
  // layout's. All inner column widths are the same, calculated as in the 3col
  // layout. It was columnW * 0.5 + innerColumnW, which is this test's own
  // commit asserting its own arithmetic.
  assert.equal(plan.shapes.find(shape => shape.id === 'chat-0')?.props.w, 300)
  // The FAR column -- what this test is actually about -- is unchanged: it sits
  // in the second margin rather than beside the document.
  assert.equal(plan.shapes.find(shape => shape.id === 'source-editor')?.props.w, 750)
})

test('a panel opened by a press moves onto the screen, and shrinks only when the screen is smaller', () => {
  const screen = { w: 1194, h: 834 }
  const fits = { x: 446, y: 120, w: 400, h: 600 }
  assert.deepEqual(fitPanelOnScreen(fits, screen), fits)
  // Pressing a link low in a chat on an iPad.
  assert.deepEqual(fitPanelOnScreen({ ...fits, y: 285 }, screen), { ...fits, y: 226 })
  assert.deepEqual(fitPanelOnScreen({ ...fits, x: 1000, y: -90 }, screen), { ...fits, x: 786, y: 8 })
  assert.deepEqual(fitPanelOnScreen(fits, { w: 390, h: 500 }), { x: 8, y: 8, w: 374, h: 484 })
})
