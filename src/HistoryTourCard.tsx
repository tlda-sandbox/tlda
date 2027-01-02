import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react'
import { cardFont, cardRect, openingPlace, placeOf, readPlace, resized, type CardPlace } from './historyCardPlace'

const PLACE_KEY = 'tlda:history-card'
const CORNERS: CardPlace['from'][] = [
  { x: 'left', y: 'top' }, { x: 'right', y: 'top' }, { x: 'left', y: 'bottom' }, { x: 'right', y: 'bottom' },
]
/** How long the frame stays after a finger lifts. A pointer that hovers shows it by hovering. */
const FRAME_MS = 2500

const windowSize = () => ({ w: window.innerWidth, h: window.innerHeight })
function stored(): CardPlace | null {
  try { return readPlace(localStorage.getItem(PLACE_KEY)) } catch { return null }
}

type Gesture = { id: number; x: number; y: number; rect: ReturnType<typeof cardRect>; corner: CardPlace['from'] | null }

function Card({ text }: { text: string }) {
  const [room, setRoom] = useState(windowSize)
  const [chosen, setChosen] = useState(stored)
  const [height, setHeight] = useState(0)
  const [touched, setTouched] = useState(false)
  const card = useRef<HTMLDivElement>(null)
  const gesture = useRef<Gesture | null>(null)
  const place = chosen ?? openingPlace(room)
  const rect = cardRect(place, height, room)

  useEffect(() => {
    const onResize = () => setRoom(windowSize())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // The height is the text's, and the place from a far edge needs it before paint.
  useLayoutEffect(() => {
    if (card.current) setHeight(card.current.offsetHeight)
  }, [text, rect.w])

  useEffect(() => {
    if (!touched) return
    const timer = setTimeout(() => { if (!gesture.current) setTouched(false) }, FRAME_MS)
    return () => clearTimeout(timer)
  }, [touched, chosen])

  // The corners are in the card, so the card hears every press; where it
  // landed says whether it moves or resizes.
  const begin = (event: PointerEvent<HTMLElement>) => {
    if (gesture.current || event.button !== 0) return
    const corner = CORNERS[Number((event.target as HTMLElement).dataset.corner ?? -1)] ?? null
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, rect, corner }
    setTouched(true)
  }
  const move = (event: PointerEvent<HTMLElement>) => {
    const start = gesture.current
    if (!start || event.pointerId !== start.id) return
    event.stopPropagation()
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    setChosen(start.corner
      ? resized(start.rect, start.corner, dx, dy, room)
      : placeOf({ ...start.rect, left: start.rect.left + dx, top: start.rect.top + dy }, room))
  }
  const end = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerId !== gesture.current?.id) return
    event.stopPropagation()
    gesture.current = null
    if (!chosen) return
    // Kept as drawn, from the edges it ended up nearer to.
    const kept = placeOf(rect, room)
    setChosen(kept)
    try { localStorage.setItem(PLACE_KEY, JSON.stringify(kept)) } catch { /* this visit only */ }
  }

  return (
    <div
      ref={card}
      className={`history-tour-card${touched ? ' is-touched' : ''}`}
      role="status"
      style={{ left: rect.left, top: rect.top, width: rect.w, fontSize: cardFont(rect.w) }}
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
    >
      {text}
      {CORNERS.map((corner, index) => (
        <span key={`${corner.y}-${corner.x}`} className={`history-card-corner ${corner.y} ${corner.x}`} data-corner={index} aria-hidden="true" />
      ))}
    </div>
  )
}

/** The guide's narration. A viewer puts it where they like, as big as they like. */
export function HistoryTourCard({ tour }: { tour: typeof import('./historyTour') }) {
  const { cards, card } = useSyncExternalStore(tour.subscribeTour, tour.getTourState)
  return cards && card ? <Card text={card} /> : null
}
