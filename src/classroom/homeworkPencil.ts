import { Vec, type Editor, type TLPointerEventInfo } from 'tldraw'

/** What a Pencil presses. Anywhere else on the homework, it draws. */
const PRESSED = 'a, button, input, textarea, select, summary, label, audio, video, iframe, canvas:not(.tl-canvas-overlays), .nb-ui, .nb-grip, .cm-editor,'
  + ' [role="button"]:not(.nb-empty), [role="slider"], [role="tab"], [contenteditable="true"]'

/**
 * A Pencil draws on the homework page without a tool being picked first, over
 * the page itself (`attachFrame`) and at its sides. `ink` is the layer it draws
 * on. Fingers are left to the canvas, except a hand that rests while it draws.
 */
export function createHomeworkPencil(book: Editor, ink: () => Editor | null) {
  let pen: { id: number; editor: Editor; screenX: number; screenY: number } | null = null
  let endedAt = -Infinity
  const resting = new Set<number>()
  const swallow = (event: Event) => { if (event.cancelable) event.preventDefault(); event.stopImmediatePropagation() }

  function attach(view: Window, frame: HTMLIFrameElement | null) {
    const info = (event: PointerEvent, name: 'pointer_down' | 'pointer_move' | 'pointer_up'): TLPointerEventInfo => {
      const box = frame?.getBoundingClientRect()
      const scale = box && frame!.offsetWidth ? box.width / frame!.offsetWidth : 1
      const point = new Vec((box?.left ?? 0) + event.clientX * scale, (box?.top ?? 0) + event.clientY * scale, event.pressure || 0.5)
      return { type: 'pointer', name, target: 'canvas', point, pointerId: event.pointerId, button: 0,
        isPen: true, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false }
    }
    const down = (event: PointerEvent) => {
      const target = event.target as Element
      const editor = ink()
      if (event.pointerType !== 'pen' || event.button !== 0 || !editor || book.getCurrentToolId() !== 'select') return
      if (!target?.closest || target.closest(PRESSED)) return
      if (!frame && (!target.closest('.classroom-reader .tl-canvas') || target.closest('.tl-html-container'))) return
      swallow(event)
      pen = { id: event.pointerId, editor, screenX: event.screenX, screenY: event.screenY }
      target.setPointerCapture?.(event.pointerId)
      editor.setCurrentTool('draw')
      editor.dispatch(info(event, 'pointer_down'))
    }
    const move = (event: PointerEvent) => {
      if (pen?.id !== event.pointerId) return
      swallow(event)
      const between = event.getCoalescedEvents?.() ?? []
      for (const each of between.length ? between : [event]) pen.editor.dispatch(info(each, 'pointer_move'))
    }
    const up = (event: PointerEvent) => {
      if (pen?.id !== event.pointerId) return
      swallow(event)
      const { editor } = pen
      pen = null
      endedAt = event.timeStamp
      if (event.type === 'pointercancel') editor.cancel()
      else editor.dispatch(info(event, 'pointer_up'))
      editor.setCurrentTool(book.getCurrentToolId())
      // Drawing with a Pencil once doesn't stop a finger from drawing later.
      editor.updateInstanceState({ isPenMode: false })
    }
    // The click that comes after a stroke, and not a finger's quick tap.
    const click = (event: MouseEvent) => { if ((event as PointerEvent).pointerType === 'pen' && event.timeStamp - endedAt < 400) swallow(event) }

    const touchstart = (event: TouchEvent) => {
      if (pen) {
        for (const touch of event.changedTouches) {
          const isPen = (touch as Touch & { touchType?: string }).touchType === 'stylus' || Math.hypot(touch.screenX - pen.screenX, touch.screenY - pen.screenY) < 3
          if (!isPen) resting.add(touch.identifier)
        }
      }
      if (pen || resting.size) swallow(event)
    }
    const touchmove = (event: TouchEvent) => { if (pen || resting.size) swallow(event) }
    const touchend = (event: TouchEvent) => {
      const held = pen || resting.size
      for (const touch of event.changedTouches) resting.delete(touch.identifier)
      if (held) swallow(event)
    }

    const listeners = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: up, click, touchstart, touchmove, touchend, touchcancel: touchend }
    const options = { capture: true, passive: false }
    for (const [name, listener] of Object.entries(listeners)) view.addEventListener(name, listener as EventListener, options)
    return () => { for (const [name, listener] of Object.entries(listeners)) view.removeEventListener(name, listener as EventListener, options) }
  }

  return { attachFrame: (frame: HTMLIFrameElement) => attach(frame.contentWindow!, frame), destroy: attach(window, null) }
}
