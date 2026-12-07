import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { bindTouchGhostClickGuard, CHAT_CONTROL_SELECTOR, isSingleTouchOnControl } from '../src/shapes/chatControlTouch.mjs'

test('isSingleTouchOnControl matches single-finger touch start/end on chat controls and inner spans', () => {
  const dom = new JSDOM(`<!doctype html><div class="fleet-chat-log">
    <div class="chat-activity-card activity-prose-fold collapsed">
      <button type="button" class="activity-header" aria-expanded="false">
        <span class="activity-expand"></span>
        <span class="activity-latest-prose">Cleared the unattributed-save build notice.</span>
      </button>
    </div>
    <button type="button" class="reasoning-expand">show all</button>
    <button type="button" class="schedule-loop-toggle"><span>3x</span></button>
    <div class="chat-line"><span class="plain-text">Normal message prose</span></div>
  </div>`)
  const { document } = dom.window

  const proseSpan = document.querySelector('.activity-latest-prose')
  const reasoningBtn = document.querySelector('.reasoning-expand')
  const loopSpan = document.querySelector('.schedule-loop-toggle span')
  const plainProse = document.querySelector('.plain-text')

  assert.ok(proseSpan.closest(CHAT_CONTROL_SELECTOR))
  assert.equal(isSingleTouchOnControl(proseSpan, 1, 1, 'start'), true)
  assert.equal(isSingleTouchOnControl(proseSpan, 0, 1, 'end'), true)
  assert.equal(isSingleTouchOnControl(reasoningBtn, 1, 1, 'start'), true)
  assert.equal(isSingleTouchOnControl(loopSpan, 0, 1, 'end'), true)

  // Non-control prose must NOT be intercepted so canvas/log defaults stay intact.
  assert.equal(isSingleTouchOnControl(plainProse, 1, 1, 'start'), false)
  assert.equal(isSingleTouchOnControl(plainProse, 0, 1, 'end'), false)
  assert.equal(isSingleTouchOnControl(null, 1, 1, 'start'), false)

  // Multi-finger gestures must NEVER be stopped on controls.
  assert.equal(isSingleTouchOnControl(proseSpan, 2, 1, 'start'), false)
  assert.equal(isSingleTouchOnControl(proseSpan, 3, 1, 'start'), false)
  assert.equal(isSingleTouchOnControl(proseSpan, 1, 1, 'end'), false)
  assert.equal(isSingleTouchOnControl(proseSpan, 0, 2, 'end'), false)
})

test('bindTouchGhostClickGuard prevents touchend click synthesis only after a touch pointerup', () => {
  const dom = new JSDOM(`<!doctype html><button type="button" class="semantic-operation-collapse">Collapse</button>`)
  const { document, Event } = dom.window
  const btn = document.querySelector('button')
  const unbind = bindTouchGhostClickGuard(btn)

  // 1. After a touch pointerup, the following cancelable touchend calls preventDefault().
  const ptrUp = new Event('pointerup', { bubbles: true, cancelable: true })
  Object.defineProperty(ptrUp, 'pointerType', { value: 'touch' })
  btn.dispatchEvent(ptrUp)
  const touchEndAfterTap = new Event('touchend', { bubbles: true, cancelable: true })
  btn.dispatchEvent(touchEndAfterTap)
  assert.equal(touchEndAfterTap.defaultPrevented, true)

  // 2. One-shot: a subsequent touchend without a touch pointerup (e.g. scroll drag) is NOT prevented.
  const touchEndDrag = new Event('touchend', { bubbles: true, cancelable: true })
  btn.dispatchEvent(touchEndDrag)
  assert.equal(touchEndDrag.defaultPrevented, false)

  // 3. pointercancel clears the flag so a cancelled touch never blocks the next touchend.
  const ptrUp2 = new Event('pointerup', { bubbles: true, cancelable: true })
  Object.defineProperty(ptrUp2, 'pointerType', { value: 'touch' })
  btn.dispatchEvent(ptrUp2)
  btn.dispatchEvent(new Event('pointercancel', { bubbles: true }))
  const touchEndAfterCancel = new Event('touchend', { bubbles: true, cancelable: true })
  btn.dispatchEvent(touchEndAfterCancel)
  assert.equal(touchEndAfterCancel.defaultPrevented, false)

  // 4. Mouse pointerup does not arm the touch guard.
  const mouseUp = new Event('pointerup', { bubbles: true, cancelable: true })
  Object.defineProperty(mouseUp, 'pointerType', { value: 'mouse' })
  btn.dispatchEvent(mouseUp)
  const touchEndAfterMouse = new Event('touchend', { bubbles: true, cancelable: true })
  btn.dispatchEvent(touchEndAfterMouse)
  assert.equal(touchEndAfterMouse.defaultPrevented, false)

  unbind()
})
