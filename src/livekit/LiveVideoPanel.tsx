import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { Editor, TLShapeId, TLViewportId } from 'tldraw'
import { frameFromHudPresence } from '../wm/fleet-interaction-frame'
import { getHudEditor } from '../wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { isMyFleetShape, placeFleetShapeAtScreenPoint } from '../shapes/fleet-utils'
import { getLiveVideoTiles, subscribeLiveVideoTiles } from './liveVideoRegistry'

interface FleetVideoShapeRecord {
  id: string
  type: 'fleet-video'
  props: { title?: string; tileKeys?: string }
  isLocked?: boolean
}

function isFleetVideoShapeRecord(shape: unknown): shape is FleetVideoShapeRecord {
  return (
    !!shape &&
    typeof shape === 'object' &&
    (shape as { type?: unknown }).type === 'fleet-video' &&
    typeof (shape as { id?: unknown }).id === 'string'
  )
}

function asShapeId(id: string): TLShapeId {
  return id as TLShapeId
}

/** Shows the call's video on the canvas of the project that is open. */
export function LiveVideoPanel({ editor }: { editor: Editor }) {
  const videoShapeIdRef = useRef<string | null>(null)
  const autoVideoShapeRef = useRef(false)
  const tiles = useSyncExternalStore(subscribeLiveVideoTiles, getLiveVideoTiles)
  const videoKeys = useMemo(() => [...tiles.filter(tile => tile.local), ...tiles.filter(tile => !tile.local)].map(tile => tile.key), [tiles])

  const deleteVideoShape = useCallback((id: string) => {
    const shape = editor.getShape(asShapeId(id))
    if (!shape) return
    editor.run(() => {
      const current = editor.getShape(asShapeId(id))
      if (current?.isLocked) editor.updateShape({ id: current.id, type: current.type, isLocked: false })
      if (editor.getShape(asShapeId(id))) editor.deleteShape(asShapeId(id))
    }, { history: 'ignore' })
  }, [editor])

  // The call goes on in the next project; the panel made for it here does not
  // stay behind.
  useEffect(() => () => {
    if (autoVideoShapeRef.current && videoShapeIdRef.current) deleteVideoShape(videoShapeIdRef.current)
  }, [deleteVideoShape])

  useEffect(() => {
    const existingId = videoShapeIdRef.current
    if (videoKeys.length === 0) {
      if (autoVideoShapeRef.current && existingId) deleteVideoShape(existingId)
      videoShapeIdRef.current = null
      autoVideoShapeRef.current = false
      return
    }

    const tileKeys = JSON.stringify(videoKeys)
    if (existingId && editor.getShape(asShapeId(existingId))) {
      editor.run(() => {
        editor.updateShape({
          id: asShapeId(existingId),
          type: 'fleet-video' as never,
          props: { tileKeys },
        })
      }, { history: 'ignore' })
      return
    }

    const fleetVideoShapes = (editor.getCurrentPageShapes() as readonly unknown[])
      .filter(isFleetVideoShapeRecord)
    const ownedVideoShapes = fleetVideoShapes
      .filter(shape => isMyFleetShape(shape))
    const reusable = ownedVideoShapes[0]
    if (reusable && editor.getShape(asShapeId(reusable.id))) {
      editor.run(() => {
        const shape = editor.getShape(asShapeId(reusable.id))
        if (shape?.isLocked) editor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
        editor.updateShape({
          id: asShapeId(reusable.id),
          type: 'fleet-video' as never,
          props: { tileKeys },
        })
        for (const duplicate of ownedVideoShapes.slice(1)) {
          const current = editor.getShape(duplicate.id as Parameters<Editor['getShape']>[0])
          if (!current) continue
          if (current.isLocked) editor.updateShape({ id: current.id, type: current.type, isLocked: false })
          editor.deleteShape(current)
        }
      }, { history: 'ignore' })
      videoShapeIdRef.current = reusable.id
      // One that already shows a call was made for it, before a reload.
      autoVideoShapeRef.current = !!reusable.props.tileKeys && reusable.props.tileKeys !== '[]'
      return
    }

    let cancelled = false
    const w = 260
    const h = 172
    void placeFleetShapeAtScreenPoint(editor, 'fleet-video', 24 + w / 2, 72 + h / 2, w, h, {
      tileKeys,
    }, {
      select: false,
      // A fixed corner placement, not a gesture: 24,72 are screen coordinates
      // this code chose, so there is no projecting viewport to inherit.
      frame: frameFromHudPresence(editor, FLEET_HUD_VIEWPORT_ID as TLViewportId, !!getHudEditor()),
    }).then((id) => {
      if (!id || cancelled) return
      videoShapeIdRef.current = id
      autoVideoShapeRef.current = true
    })
    return () => { cancelled = true }
  }, [deleteVideoShape, editor, videoKeys])

  return null
}
