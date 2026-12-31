import type { ReactNode } from 'react'
import type { Editor } from 'tldraw'
import { RAIL_GAP } from '../hooks/columnHandle'
import { SMALLEST } from './fitBeside'
import './AwayMarker.css'

/** What is blank to the left of the divider, for the longest marker, and to its right. */
const BEFORE = 170, AFTER = 90

export interface MarkerPlace { x: number; between: boolean }

/**
 * Where across the screen a marker goes: between the paper's words and the
 * column's, ending short of the column's, where it covers neither. Without that
 * room it is over whatever of the column shows, and null when little does.
 */
export function markerPlace(editor: Editor, columnX: number, width: number): MarkerPlace | null {
  const view = editor.getViewportPageBounds(), zoom = editor.getZoomLevel(), screen = editor.getViewportScreenBounds()
  const divider = (columnX - RAIL_GAP - view.x) * zoom
  if (zoom >= SMALLEST && divider >= BEFORE && divider <= screen.w - AFTER) return { x: Math.round(screen.x + divider + AFTER * zoom), between: true }
  const left = Math.max(view.x, columnX), right = Math.min(view.maxX, columnX + width)
  return (right - left) * zoom < 120 ? null : { x: Math.round(screen.x + ((left + right) / 2 - view.x) * zoom), between: false }
}

/** Which way the next edit or change is, when it's off the screen. A press goes to it. */
export function AwayMarker({ way, place, onClick, children }: { way: 'above' | 'below'; place: MarkerPlace; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={`away-marker away-marker--${way}${place.between ? ' away-marker--between' : ''}`} style={{ left: place.x }}
      onPointerDown={event => event.stopPropagation()} onClick={onClick}
    >{way === 'above' ? '↑' : '↓'} {children}</button>
  )
}
