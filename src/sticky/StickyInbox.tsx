import { useEffect, useId, useRef, useState } from 'react'
import './StickyInbox.css'

export type StickyInboxRow = {
  id: string
  counterpart: string
  anchor: string
  unread: boolean
}

export function StickyInbox({ rows, onOpen, className = '' }: {
  rows: readonly StickyInboxRow[]
  onOpen: (id: string) => void
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const list = useId()
  const unread = rows.filter(row => row.unread).length
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      button.current?.focus()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  return <div ref={root} className={'sticky-inbox ' + className} onPointerDown={e => e.stopPropagation()}>
    <button type="button" ref={button} className="sticky-inbox-toggle" aria-expanded={open} aria-controls={list}
      aria-label={unread ? `Sticky inbox, ${unread} unread` : 'Sticky inbox'} onClick={() => setOpen(!open)}>
      <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 11 5 4h10l3 7v5H2zM2 11h5l1.5 2h3l1.5-2h5"/>
      </svg>
      Inbox
      {unread > 0 && <span className="sticky-inbox-count">{unread}</span>}
    </button>
    {open && <section className="sticky-inbox-list" id={list} aria-label="Received stickies">
      {!rows.length && <p>No stickies received on this document.</p>}
      {rows.map(row => <button key={row.id} type="button" onClick={() => { setOpen(false); onOpen(row.id) }}>
        <span className="sticky-inbox-dot" aria-label={row.unread ? 'Unread' : undefined} />
        <span><strong>{row.counterpart}</strong><span>{row.anchor}</span></span>
      </button>)}
    </section>}
  </div>
}
