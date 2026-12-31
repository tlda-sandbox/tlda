import { useEffect, useSyncExternalStore } from 'react'
import type { Editor, TLShape, TLShapePartial } from 'tldraw'
import { maximizedFleetPanel } from '../shapes/fleet-maximize'
import { hudOrigins, hudPanels, hudPlacement, panelPosition } from '../shapes/fleet-placement'
import { FLEET_SHAPE_TYPES, createHudPanel, forceDeleteShapes, isMyFleetShape } from '../shapes/fleet-utils'
import { dispatchFleetHudToggle } from '../wm/editor-host-bridge'
import { isFleetHudHidden } from '../wm/fleet-hud-state'
import { getVideoPlace, setVideoPlace, subscribeVideoPlace, type VideoPlace } from './callVideoPlace'
import { getLiveSession, subscribeLiveSession } from './liveSession'
import { getLiveVideoTiles, subscribeLiveVideoTiles } from './liveVideoRegistry'

const mine = (editor: Editor) => editor.getCurrentPageShapes().filter(shape => (shape.type as string) === 'fleet-video' && isMyFleetShape(shape))
const byItself = (shape: TLShape) => shape.meta?.openedByCall === true

/**
 * Opens a Video panel when a call has cameras on and this project has none, at
 * the place the last project had it, and takes that one away after the call. It
 * is otherwise a panel like any other: one closed during a call stays closed,
 * and one taken from the Shapes menu stays in its project.
 */
export function CallVideoPanel({ editor }: { editor: Editor }) {
  const { intent } = useSyncExternalStore(subscribeLiveSession, getLiveSession)
  const cameras = useSyncExternalStore(subscribeLiveVideoTiles, getLiveVideoTiles).length > 0
  const { closed } = useSyncExternalStore(subscribeVideoPlace, getVideoPlace)

  // Closing a panel deletes it. Choosing a layout deletes it too, among others,
  // and that is not closing it.
  useEffect(() => {
    if (!intent) return
    let batch: { closed: boolean, others: boolean } | null = null
    const note = (shape: TLShape, source: string, deleted: boolean) => {
      if (source !== 'user' || !FLEET_SHAPE_TYPES.has(shape.type) || !isMyFleetShape(shape)) return
      const video = (shape.type as string) === 'fleet-video'
      if (!batch) {
        batch = { closed: false, others: false }
        queueMicrotask(() => {
          if (batch!.closed && !batch!.others && !mine(editor).length) setVideoPlace({ closed: true })
          batch = null
        })
      }
      if (video && deleted) batch.closed = true
      // One its owner put here stays here, wherever the last one was.
      else if (video) setVideoPlace(byItself(shape) ? { closed: false } : { closed: false, place: null })
      else batch.others = true
    }
    const stop = [
      editor.sideEffects.registerAfterDeleteHandler('shape', (shape, source) => note(shape, source, true)),
      editor.sideEffects.registerAfterCreateHandler('shape', (shape, source) => note(shape, source, false)),
    ]
    return () => { for (const end of stop) end() }
  }, [editor, intent])

  useEffect(() => {
    if (intent && !closed) return
    const left = mine(editor).filter(byItself)
    if (left.length) editor.run(() => forceDeleteShapes(editor, left.map(shape => shape.id)), { history: 'ignore' })
  }, [editor, intent, closed])

  useEffect(() => {
    if (!intent || closed) return
    let settled = 0, before = '', opening = false, placed = false
    const look = () => {
      if (opening || maximizedFleetPanel.get()) return
      const origins = hudOrigins(editor), [panel] = mine(editor)
      if (!panel) {
        if (!cameras) return
        if (isFleetHudHidden()) { dispatchFleetHudToggle({ expanded: true }); return }
      }
      if (!placed) {
        // The other panels take a moment to reach their place in a project that
        // has just opened, and this one is put on the screen by where they are.
        const now = JSON.stringify([origins, editor.getCamera()])
        settled = now === before ? settled + 1 : 0
        before = now
        if (settled < 3) return
        placed = true
        const place = fit(getVideoPlace().place ?? firstPlace(editor))
        if (!panel) {
          opening = true
          void createHudPanel(editor, 'fleet-video', place, {}, { openedByCall: true }).finally(() => { opening = false })
        } else if (getVideoPlace().place) move(editor, panel, place)
        return
      }
      // A layout that was chosen has taken it away with the rest.
      if (!panel) { placed = false; settled = 0; return }
      if (!origins) return
      const at = hudPanels(editor, origins).find(item => item.shape.id === panel.id)
      if (!at) return
      // Everything shifts for a moment as a project is left or opened, and that
      // is not where its owner put it.
      const place = { x: at.x, y: at.y, w: at.w, h: at.h }, now = JSON.stringify(place)
      settled = now === before ? settled + 1 : 0
      before = now
      if (settled === 4 && now !== JSON.stringify(getVideoPlace().place)) setVideoPlace({ place })
    }
    const timer = setInterval(look, 150)
    return () => clearInterval(timer)
  }, [editor, intent, closed, cameras])
  return null
}

/** At the top left, and clear of the toolbar, which would cover its buttons. */
function firstPlace(editor: Editor): VideoPlace {
  const place = { x: 24, y: 72, w: 260, h: 172 }
  const bar = editor.getContainer().querySelector('.tlui-main-toolbar--vertical')?.getBoundingClientRect()
  if (bar?.width && bar.left < place.x + place.w && bar.top < place.y + place.h && bar.bottom > place.y) place.x = Math.max(place.x, bar.right + 8)
  return place
}

/** On this screen, if the last one was bigger. */
function fit({ x, y, w, h }: VideoPlace): VideoPlace {
  return { w, h, x: Math.max(0, Math.min(x, window.innerWidth - w)), y: Math.max(0, Math.min(y, window.innerHeight - h)) }
}

function move(editor: Editor, shape: TLShape, place: VideoPlace) {
  const view = hudPlacement(editor)
  if (!view) return
  const { x, y, meta } = panelPosition(view, place)
  editor.run(() => editor.updateShape({ id: shape.id, type: shape.type, x, y, meta: { ...shape.meta, ...meta }, props: { w: place.w, h: place.h } } as TLShapePartial), { history: 'ignore', ignoreShapeLock: true })
}
