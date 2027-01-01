import { tlenv, type Editor } from 'tldraw'

/** Chrome and Firefox report a trackpad pinch as a wheel with Control held. This is the most one of them zooms, as in tldraw. */
const MOST_ZOOM = 10

type Wheel = Pick<WheelEvent, 'deltaX' | 'deltaY' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>

export function wheelZoomToolActive(editor: Editor): boolean {
  return editor.isIn('zoom') && !editor.inputs.getIsEditing()
}

/**
 * What the canvas makes of a wheel, for one it didn't receive itself: over a
 * framed page, a panel or an answer sheet. `x` and `y` are how far to pan. `z`
 * is how far to zoom, and is all that a pinch goes by. The same as tldraw's own
 * `normalizeWheel`, which it does not make public.
 */
export function canvasWheelDelta({ deltaX, deltaY, shiftKey, altKey, ctrlKey, metaKey }: Wheel): { x: number; y: number; z: number } {
  if (ctrlKey || altKey || metaKey) {
    const zoom = Math.abs(deltaY) > MOST_ZOOM ? MOST_ZOOM * Math.sign(deltaY) : deltaY
    return { x: -deltaX, y: -deltaY, z: -zoom / 100 }
  }
  // Shift scrolls sideways. On a Mac the browser has already turned it.
  if (shiftKey && !tlenv.isDarwin && !tlenv.isIos) return { x: -deltaY, y: 0, z: 0 }
  return { x: -deltaX, y: -deltaY, z: 0 }
}
