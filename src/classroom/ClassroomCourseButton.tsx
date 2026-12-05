import { useEffect, useRef, useState, type ReactNode } from 'react'
import './ClassroomCourseButton.css'

/**
 * The course's own controls — sign-in, who is reading, homework and hand-in —
 * behind one icon in the bottom-right stack, where testing keeps its own
 * controls. Skip, on the strip that held them across the top of the page:
 * "those controls can be there. I just don't know why it's styled like that",
 * and then that they go where his controls are in testing, the small faded
 * icons at the bottom right. The icon takes the voice-note button's seat,
 * which Classroom does not have; the Lectures pill keeps the seat above it.
 */
export function ClassroomCourseButton({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', escape)
    return () => { window.removeEventListener('pointerdown', outside, true); window.removeEventListener('keydown', escape) }
  }, [open])
  return <div ref={root} className="classroom-course">
    {open && <div className="classroom-course-popup" role="dialog" aria-label={label}>{children}</div>}
    <button type="button" className="classroom-course-btn" aria-label={label} title={label} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 9l10-5 10 5-10 5z" />
        <path d="M6 11v5c0 1.5 2.7 3 6 3s6-1.5 6-3v-5" />
        <path d="M22 9v5" />
      </svg>
    </button>
  </div>
}
