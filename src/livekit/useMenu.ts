import { useEffect, useRef, useState } from 'react'

/** Which menu of a control is open, if any. Pressing elsewhere or Escape closes it. */
export function useMenu<Name extends string>() {
  const [open, setOpen] = useState<Name | null>(null)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (event: Event) => { if (!root.current?.contains(event.target as Node) && !(event.target as Element).closest?.('.call-menu')) setOpen(null) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(null) }
    window.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', escape)
    return () => { window.removeEventListener('pointerdown', away, true); window.removeEventListener('keydown', escape) }
  }, [open])
  return { root, open, close: () => setOpen(null), toggle: (name: Name) => setOpen(open === name ? null : name) }
}
