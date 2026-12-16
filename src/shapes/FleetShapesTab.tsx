import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { Editor } from 'tldraw'
import { createHudPanel } from './fleet-utils'
import { FLEET_TOOL_DIMS, type FleetPanelType } from './fleet-panel-registry'
import { panelPreview, type PanelRect } from './fleet-placement'

const choices: [FleetPanelType, string][] = [
  ['fleet-chat', 'Chat'], ['fleet-source-editor', 'Editor'],
  ['fleet-agents', 'Agents'], ['fleet-search', 'Search'],
  ['fleet-docview', 'Documents'], ['fleet-inbox', 'Inbox'],
  ['fleet-deck-library', 'Library'], ['fleet-notifications', 'Notifications'],
]

export function FleetShapesTab({ editor }: { editor: Editor }) {
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [ghost, setGhost] = useState<PanelRect | null>(null)
  const cancel = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    const el = menu.current
    if (!anchor || !el || !button.current) return
    el.style.setProperty('--fleet-base-font', getComputedStyle(button.current).getPropertyValue('--fleet-base-font'))
    const { width, height } = el.getBoundingClientRect()
    el.style.left = Math.max(6, Math.min(window.innerWidth - 6, anchor.right) - width) + 'px'
    el.style.top = Math.max(6, Math.min(window.innerHeight - 6 - height, anchor.y - height / 2)) + 'px'
  }, [anchor])

  useEffect(() => {
    if (!anchor) return
    const close = () => { cancel.current(); setAnchor(null) }
    const outside = (e: Event) => {
      if (!menu.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) close()
    }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', escape, true)
    window.addEventListener('blur', close)
    return () => {
      cancel.current()
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', close)
    }
  }, [anchor])

  function drag(event: PointerEvent<HTMLButtonElement>, type: FleetPanelType) {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    event.stopPropagation()
    const { clientX, clientY, pointerId, currentTarget } = event
    currentTarget.setPointerCapture(pointerId)
    const preventSelection = (e: Event) => e.preventDefault()
    const { w, h } = FLEET_TOOL_DIMS[type]
    let preview: PanelRect | null = null
    const move = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return
      e.stopPropagation()
      const x = e.clientX, y = e.clientY
      if (!preview && Math.hypot(x - clientX, y - clientY) < 5) return
      preview = panelPreview(editor, { x, y }, { x: x - w / 2, y: y - h / 2, w, h })
      setGhost(preview)
    }
    const stop = (e?: globalThis.PointerEvent) => {
      if (e && e.pointerId !== pointerId) return
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', drop, true)
      window.removeEventListener('pointercancel', stop, true)
      window.removeEventListener('selectstart', preventSelection, true)
      currentTarget.removeEventListener('lostpointercapture', stop)
      if (currentTarget.hasPointerCapture(pointerId)) currentTarget.releasePointerCapture(pointerId)
      cancel.current = () => {}
      setGhost(null)
    }
    const drop = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return
      e.stopPropagation()
      stop()
      if (preview) {
        setAnchor(null)
        void createHudPanel(editor, type, preview)
      }
    }
    cancel.current = stop
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', drop, true)
    window.addEventListener('pointercancel', stop, true)
    window.addEventListener('selectstart', preventSelection, true)
    currentTarget.addEventListener('lostpointercapture', stop)
  }

  return <>
    <button ref={button} className="fleet-shapes-btn" title="Shapes" aria-label="Shapes" aria-expanded={!!anchor}
      onClick={e => { e.stopPropagation(); setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect()) }}>
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <rect x="1" y="1" width="5" height="5" rx="1"/><circle cx="12" cy="3.5" r="2.5"/>
        <rect x="1" y="10" width="5" height="5" rx="1"/><path d="M9 12.5h6M12 9.5v6"/>
      </svg>
    </button>
    {anchor && createPortal(<>
      {/* Keep the pressed button mounted so it retains pointer capture. */}
      <div className="fleet-shapes-palette" role="dialog" aria-label="Shapes" ref={menu}
        style={{ visibility: ghost ? 'hidden' : undefined }}
        onPointerDown={e => e.stopPropagation()}>
        <strong>Drag a shape into place</strong>
        {choices.map(([type, label]) => <button key={type} onPointerDown={e => drag(e, type)}>{label}</button>)}
      </div>
      {ghost && <div className="fleet-tool-ghost fleet-shapes-ghost"
        style={{ left: ghost.x, top: ghost.y, width: ghost.w, height: ghost.h }}/>}
    </>, document.body)}
  </>
}
