import type { ReactNode } from 'react'
import type { Editor } from 'tldraw'
import { RAIL_GAP } from '../hooks/columnHandle'
import { OUTER_MARGIN } from './fitBeside'
import './AwayMarker.css'

/** The type is narrow at this size: how wide a letter comes to, at most. */
const LETTER = 5.7
/** Between a marker and the words on each side of it. */
const CLEAR = 4

export interface MarkerPlace { x: number; room: number }

/**
 * Where across the screen a marker goes, and how much room it has there: the
 * blank between the paper's words and the divider, or whichever other margin of
 * the two is on the screen. Null when only words are, since it covers none.
 */
export function markerPlace(editor: Editor, columnX: number, width: number): MarkerPlace | null {
  const view = editor.getViewportPageBounds(), zoom = editor.getZoomLevel(), screen = editor.getViewportScreenBounds()
  const divider = columnX - RAIL_GAP
  const blanks = [[divider - OUTER_MARGIN - 38, divider], [columnX, columnX + OUTER_MARGIN], [columnX + width - OUTER_MARGIN, columnX + width + OUTER_MARGIN], [-OUTER_MARGIN, OUTER_MARGIN]]
  for (const [from, to] of blanks) {
    const left = Math.max(from, view.x), right = Math.min(to, view.maxX), room = (right - left) * zoom - 2 * CLEAR
    if (room >= 30) return { x: Math.round(screen.x + ((left + right) / 2 - view.x) * zoom), room }
  }
  return null
}

/** Which way the next edit or change is, when it's off the screen, or only how many where there is no room to say. A press goes to it. */
export function AwayMarker({ way, place, count, says, onClick }: { way: 'above' | 'below'; place: MarkerPlace; count: number; says: string; onClick: () => void }) {
  const arrow = way === 'above' ? '↑' : '↓', whole = `${arrow} ${says}`
  const words: ReactNode = whole.length * LETTER <= place.room ? whole : `${arrow} ${count}`
  return (
    <button type="button" className={`away-marker away-marker--${way}`} style={{ left: place.x }} title={says} aria-label={says}
      onPointerDown={event => event.stopPropagation()} onClick={onClick}
    >{words}</button>
  )
}
