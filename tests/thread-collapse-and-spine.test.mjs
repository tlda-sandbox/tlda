import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { computeFloatingCollapseTop } from '../src/shapes/chatViewportAnchor.mjs'
import {
  flushFloatingCollapsePlacements,
  getFloatingCollapseStateForTest,
  registerFloatingCollapse,
  scheduleFloatingCollapseForScroller,
  syncFloatingCollapseFor,
  syncFloatingCollapseTree,
} from '../src/shapes/floatingCollapseController.mjs'

test('computeFloatingCollapseTop is zoom-invariant and keeps Collapse visible in the bottom half when zoomed out', () => {
  // Unscaled scene: scroller 500px tall at top=100, shell 1200px tall at top=0,
  // rotated Collapse label 52px painted height, 22px layout offsetHeight.
  // True unscaled viewport middle relative to shell top = 100 + 250 - 0 = 350 -> top = 339px.
  for (const scale of [0.5, 0.75, 1, 1.5, 2]) {
    const top = computeFloatingCollapseTop({
      scrollerTop: 100 * scale,
      scrollerHeight: 500 * scale,
      shellTop: 0 * scale,
      shellHeight: 1200 * scale,
      paintedHeight: 52 * scale,
      buttonOffsetHeight: 22,
      scale,
    })
    assert.equal(top, '339px', `scale=${scale} must produce identical unscaled top`)
  }

  // Scrolled into the bottom half of a 1200px thread at 50% zoom:
  // unscaled scroller spans [800, 1300] relative to shell top (middle = 1050).
  // Old unscaled-clientHeight/scaled-shellRect math clamped hi to 587px and stranded
  // Collapse 463px above the viewport; zoom-correct math places it at 1039px.
  const bottomHalfAtHalfZoom = computeFloatingCollapseTop({
    scrollerTop: 50,
    scrollerHeight: 250,
    shellTop: -350, // (50 - (-350)) / 0.5 = 800px scrolled past shell top
    shellHeight: 600,
    paintedHeight: 26,
    buttonOffsetHeight: 22,
    scale: 0.5,
  })
  assert.equal(bottomHalfAtHalfZoom, '1039px')

  // Clamps to top and bottom edges of the shell.
  assert.equal(computeFloatingCollapseTop({
    scrollerTop: 0,
    scrollerHeight: 500,
    shellTop: 400,
    shellHeight: 1200,
    paintedHeight: 52,
    buttonOffsetHeight: 22,
    scale: 1,
  }), '15px') // lo = 26, 26 - 11 = 15

  assert.equal(computeFloatingCollapseTop({
    scrollerTop: 0,
    scrollerHeight: 500,
    shellTop: -1150,
    shellHeight: 1200,
    paintedHeight: 52,
    buttonOffsetHeight: 22,
    scale: 1,
  }), '1163px') // hi = 1174, 1174 - 11 = 1163

  // Off-screen or collapsed (0-height) returns null.
  assert.equal(computeFloatingCollapseTop({
    scrollerTop: 100,
    scrollerHeight: 400,
    shellTop: 600,
    shellHeight: 300,
    paintedHeight: 52,
    buttonOffsetHeight: 22,
    scale: 1,
  }), null)
  assert.equal(computeFloatingCollapseTop({
    scrollerTop: 100,
    scrollerHeight: 400,
    shellTop: 120,
    shellHeight: 0,
    paintedHeight: 52,
    buttonOffsetHeight: 22,
    scale: 1,
  }), null)
})

function setupFloatingFixture(t, { initialScale = 1 } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const { document } = dom.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancel = globalThis.cancelAnimationFrame
  const prevRO = globalThis.ResizeObserver
  const rafQueue = []
  globalThis.requestAnimationFrame = cb => {
    rafQueue.push(cb)
    return rafQueue.length
  }
  globalThis.cancelAnimationFrame = () => {}
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  t.after(() => {
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancel
    globalThis.ResizeObserver = prevRO
    dom.window.close()
  })

  const state = {
    scale: initialScale,
    scrollerTop: 100,
    scrollerHeight: 500,
    shellTop: 0,
    shellHeight: 1200,
    outerTop: -50,
    outerHeight: 1500,
  }

  const scroller = document.createElement('div')
  scroller.className = 'fleet-chat-log fleet-chat-log-anchored'
  Object.defineProperty(scroller, 'clientHeight', { get: () => state.scrollerHeight, configurable: true })
  Object.defineProperty(scroller, 'offsetHeight', { get: () => state.scrollerHeight, configurable: true })
  scroller.getBoundingClientRect = () => ({
    top: state.scrollerTop * state.scale,
    bottom: (state.scrollerTop + state.scrollerHeight) * state.scale,
    height: state.scrollerHeight * state.scale,
    left: 0,
    right: 600 * state.scale,
    width: 600 * state.scale,
  })
  document.body.appendChild(scroller)

  const row = document.createElement('div')
  row.setAttribute('data-item-key', 'row-1')
  scroller.appendChild(row)

  const activityFold = document.createElement('div')
  activityFold.className = 'activity-prose-fold fold-collapsible collapsed'
  const activityShell = document.createElement('div')
  activityShell.className = 'semantic-operation-expanded-shell fold-collapse-shell'
  activityShell.dataset.foldKind = 'activity-prose'
  activityShell.getBoundingClientRect = () => ({
    top: state.outerTop * state.scale,
    bottom: (state.outerTop + state.outerHeight) * state.scale,
    height: state.outerHeight * state.scale,
    left: 0,
    right: 580 * state.scale,
    width: 580 * state.scale,
  })
  const activityBtn = document.createElement('button')
  activityBtn.className = 'semantic-operation-collapse'
  Object.defineProperty(activityBtn, 'offsetHeight', { get: () => 22, configurable: true })
  Object.defineProperty(activityBtn, 'offsetWidth', { get: () => 52, configurable: true })
  activityBtn.getBoundingClientRect = () => ({
    top: 0,
    bottom: 52 * state.scale,
    height: 52 * state.scale,
    left: 0,
    right: 22 * state.scale,
    width: 22 * state.scale,
  })
  activityShell.appendChild(activityBtn)
  activityFold.appendChild(activityShell)
  row.appendChild(activityFold)

  const body = document.createElement('div')
  body.className = 'semantic-operation-body'
  const threadShell = document.createElement('div')
  threadShell.className = 'semantic-operation-expanded-shell thread-shell'
  threadShell.getBoundingClientRect = () => ({
    top: state.shellTop * state.scale,
    bottom: (state.shellTop + state.shellHeight) * state.scale,
    height: state.shellHeight * state.scale,
    left: 0,
    right: 560 * state.scale,
    width: 560 * state.scale,
  })
  const threadBtn = document.createElement('button')
  threadBtn.className = 'semantic-operation-collapse'
  Object.defineProperty(threadBtn, 'offsetHeight', { get: () => 22, configurable: true })
  Object.defineProperty(threadBtn, 'offsetWidth', { get: () => 52, configurable: true })
  threadBtn.getBoundingClientRect = () => ({
    top: 0,
    bottom: 52 * state.scale,
    height: 52 * state.scale,
    left: 0,
    right: 22 * state.scale,
    width: 22 * state.scale,
  })
  threadShell.appendChild(threadBtn)
  body.appendChild(threadShell)
  activityFold.appendChild(body)

  const flushAll = () => {
    while (rafQueue.length) {
      const cb = rafQueue.shift()
      cb(0)
    }
  }

  return {
    dom,
    document,
    state,
    scroller,
    row,
    activityFold,
    activityShell,
    activityBtn,
    body,
    threadShell,
    threadBtn,
    flushAll,
  }
}

test('floatingCollapseController resyncs on AnchoredChatList transform shifts, zoom changes, and slot.replaceWith(body) detach/reattach', t => {
  const f = setupFloatingFixture(t, { initialScale: 0.5 })
  const unregisterThread = registerFloatingCollapse(f.body, f.threadBtn)
  const unregisterActivity = registerFloatingCollapse(f.activityFold, f.activityBtn)
  t.after(() => {
    unregisterThread()
    unregisterActivity()
  })

  // Collapsed thread and collapsed activity fold stay inactive.
  assert.equal(getFloatingCollapseStateForTest(f.scroller)?.activeCount, 0)

  // Open the thread middle: activates at 50% zoom and places Collapse cleanly.
  f.threadShell.classList.add('thread-middle-open')
  syncFloatingCollapseFor(f.threadShell)
  assert.equal(getFloatingCollapseStateForTest(f.scroller)?.activeCount, 1)
  f.flushAll()
  assert.equal(f.threadBtn.style.top, '339px')

  // Simulate AnchoredChatList transform shift moving shell upward by 700 unscaled px
  // WITHOUT firing a native `scroll` event on scroller.
  f.state.shellTop = -700
  scheduleFloatingCollapseForScroller(f.scroller)
  assert.equal(getFloatingCollapseStateForTest(f.scroller)?.hasPendingPlacement, true)
  f.flushAll()
  assert.equal(f.threadBtn.style.top, '1039px', 'transform shift must reposition Collapse into the lower half at 0.5x zoom')

  // Simulate streaming activity replacing row innerHTML (detaching `body`) while an rAF
  // flushes, then `slot.replaceWith(body)` + `syncFloatingCollapseTree(body)` re-attaching
  // `body` at a new offset.
  f.body.remove()
  scheduleFloatingCollapseForScroller(f.scroller)
  flushFloatingCollapsePlacements()
  assert.equal(getFloatingCollapseStateForTest(f.scroller)?.activeCount, 0, 'detached entry deactivates cleanly')

  const slot = f.document.createElement('div')
  slot.className = 'semantic-operation-body'
  f.activityFold.appendChild(slot)
  f.state.shellTop = -300
  slot.replaceWith(f.body)
  syncFloatingCollapseTree(f.body)
  assert.equal(getFloatingCollapseStateForTest(f.scroller)?.activeCount, 1, 're-attached open thread reactivates immediately')
  f.flushAll()
  assert.equal(f.threadBtn.style.top, '639px', 're-attached open thread re-places Collapse at new offset')

  // Opening the enclosing activity-prose-fold via syncFloatingCollapseTree activates both
  // the outer activity fold AND keeps the nested open thread active.
  f.activityFold.classList.remove('collapsed')
  syncFloatingCollapseTree(f.activityFold)
  assert.equal(getFloatingCollapseStateForTest(f.scroller)?.activeCount, 2)
  f.flushAll()
  assert.equal(f.activityBtn.style.top, '389px')
  assert.equal(f.threadBtn.style.top, '639px')

  // Collapsing the thread middle deactivates only the thread entry.
  f.threadShell.classList.remove('thread-middle-open')
  syncFloatingCollapseFor(f.threadShell)
  assert.equal(getFloatingCollapseStateForTest(f.scroller)?.activeCount, 1)
})

test('floatingCollapseController self-heals if a thread shell mounted before a scroller existed and walks ancestors on nested click', t => {
  const f = setupFloatingFixture(t, { initialScale: 1 })
  // Detach body before calling registerFloatingCollapse (simulating mount before connection).
  f.body.remove()
  const unregister = registerFloatingCollapse(f.body, f.threadBtn)
  t.after(() => unregister())

  // Attach into scroller, open thread middle, and sync: must self-heal onto scroller's controller.
  f.activityFold.appendChild(f.body)
  f.threadShell.classList.add('thread-middle-open')
  syncFloatingCollapseFor(f.threadShell)
  assert.equal(getFloatingCollapseStateForTest(f.scroller)?.activeCount, 1)
  f.flushAll()
  assert.equal(f.threadBtn.style.top, '339px')

  // Add a nested fold inside the open thread and simulate clicking it after height changes:
  // controller.onClick must walk up past the inner fold to resync the enclosing threadShell.
  const innerFold = f.document.createElement('div')
  innerFold.className = 'code-block-wrap fold-collapsible'
  const innerBtn = f.document.createElement('span')
  innerBtn.className = 'code-block-toggle'
  innerFold.appendChild(innerBtn)
  f.threadShell.appendChild(innerFold)

  f.state.shellTop = -200
  innerBtn.dispatchEvent(new f.dom.window.MouseEvent('click', { bubbles: true }))
  f.flushAll()
  assert.equal(f.threadBtn.style.top, '539px', 'clicking nested fold must resync enclosing thread Collapse')
})

test('One Light thread spine is softened and collapsed-thread Collapse visibility gate stays intact', () => {
  const css = readFileSync(join(import.meta.dirname, '..', 'src', 'shapes', 'fleet-chat.css'), 'utf8')
  const spineMatch = css.match(/\.fleet-chat-shape\s+\.tool-pretty-thread\s*\{([^}]*)\}/)
  assert.ok(spineMatch, 'expected .tool-pretty-thread rule in fleet-chat.css')
  assert.match(
    spineMatch[1],
    /border-left:\s*2px\s+solid\s+color-mix\(in srgb,\s*var\(--accent,\s*#7a9ec8\)\s+28%,\s*transparent\)/,
    'thread spine must use softened 28% accent mix instead of full-opacity var(--accent)',
  )
  assert.match(
    css,
    /\.fleet-chat-shape\s+\.thread-shell\s*>\s*\.semantic-operation-collapse\s*\{\s*display:\s*none;/,
    'collapsed thread must still hide its Collapse button',
  )
  assert.match(
    css,
    /\.fleet-chat-shape\s+\.thread-shell\.thread-middle-open\s*>\s*\.semantic-operation-collapse\s*\{\s*display:\s*block;/,
    'open thread must show its Collapse button',
  )
})

test('Roomy expanded work keeps its floating Collapse control visible and quietly styled', () => {
  const roomyCss = readFileSync(join(import.meta.dirname, '..', 'src', 'shapes', 'conversational-chat.css'), 'utf8')
  const chatTsx = readFileSync(join(import.meta.dirname, '..', 'src', 'shapes', 'FleetChatShape.tsx'), 'utf8')
  assert.doesNotMatch(
    roomyCss,
    /\.roomy-work\s*>\s*\.fold-collapse-shell[^{]*\{[^}]*display:\s*none/,
    'Roomy must not hide .roomy-work > .fold-collapse-shell',
  )
  const resetIdx = roomyCss.indexOf('.fleet-chat-shape--roomy .fleet-chat-log .chat-activity-card > .activity-detail')
  const gutterIdx = roomyCss.indexOf('.fleet-chat-shape--roomy .fleet-chat-log .chat-activity-card.roomy-work:not(.collapsed) > .activity-detail')
  assert.ok(resetIdx >= 0 && gutterIdx > resetIdx, 'Expanded Roomy work gutter rule must come after the generic .activity-detail padding-inline reset')
  assert.match(
    roomyCss.slice(gutterIdx, gutterIdx + 220),
    /padding-inline:\s*var\(--chat-collapse-gutter\)\s+0/,
    'Expanded Roomy work reserves the collapse gutter on its detail body without shifting its heading',
  )
  assert.doesNotMatch(
    chatTsx,
    /usesFloatingControl\s*=\s*!fold\.classList\.contains\(['"]roomy-work['"]\)/,
    'FleetChatShape must mount the floating Collapse control on .roomy-work folds too',
  )
})
