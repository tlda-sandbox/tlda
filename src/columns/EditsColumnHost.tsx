import { useLayoutEffect, useRef } from 'react'
import { createShapeId, useValue } from 'tldraw'
import { getDeviceId, getHumanId, isDeviceReady } from '../fleet/fleet-data.mjs'
import { readIdentityEpoch } from '../fleet/identity-epoch.mjs'
import { ColumnHandle, RAIL_GAP } from '../hooks/columnHandle'
import { createPageColumnHandleSurfaceRequest, pageColumnHandleShapeMeta } from '../wm/page-column-surface'
import { requestManagedSurface } from '../wm/managed-surfaces'
import type { EditsColumnHostProps } from './types'

/** Keep the gutter usable before any passage cards arrive. */
export function EditsColumnHost({ editor, projectName, column, onColumnDragPosition }: EditsColumnHostProps) {
  const identity = useValue('edits-owner', () => readIdentityEpoch(), [])
  const handle = useRef<ColumnHandle | null>(null)
  const position = useRef({ x: column.x, y: column.yOffset, onColumnDragPosition })
  useLayoutEffect(() => {
    position.current = { x: column.x, y: column.yOffset, onColumnDragPosition }
    handle.current?.moveTo(column.x - RAIL_GAP)
  }, [column.x, column.yOffset, onColumnDragPosition])
  useLayoutEffect(() => {
    const userId = getHumanId(), deviceId = getDeviceId()
    if (!isDeviceReady() || !userId || !deviceId) return
    const rail = new ColumnHandle(editor, {
      id: createShapeId(`edits-col-handle-${column.id}`),
      meta: bounds => ({
        ...pageColumnHandleShapeMeta(requestManagedSurface(window, createPageColumnHandleSurfaceRequest({
          columnKey: `edits-${column.id}`, bounds, owner: { userId, deviceId }, source: `edits:${projectName}`,
        }))),
        sideColumnWidth: column.width,
      }),
      onDrag(dx, dy) {
        const p = position.current
        p.x += dx
        p.y += dy
        rail.moveTo(p.x - RAIL_GAP)
        p.onColumnDragPosition(p.x, p.y)
      },
    })
    handle.current = rail
    rail.create(position.current.x - RAIL_GAP)
    return () => { rail.destroy(); handle.current = null }
  }, [editor, projectName, column.id, column.width, identity])
  return <div data-edits-column={column.id} />
}
