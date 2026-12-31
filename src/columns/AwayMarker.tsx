import type { ReactNode } from 'react'
import './AwayMarker.css'

/** Which way the next edit or change is, when it's off the screen. A press goes to it. */
export function AwayMarker({ way, x, onClick, children }: { way: 'above' | 'below'; x: number; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={`away-marker away-marker--${way}`} style={{ left: x }}
      onPointerDown={event => event.stopPropagation()} onClick={onClick}
    >{way === 'above' ? '↑' : '↓'} {children}</button>
  )
}
