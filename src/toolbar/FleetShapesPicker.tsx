import { useContext, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { createShapeId, TldrawUiButton, useEditor, useValue } from 'tldraw'
import { ProjectContext } from '../PanelContext'
import { CLUSTER_SIZE } from '../shapes/ClusterShape'
import { readabilityStyleVars } from '../readabilityProfile'
import { createHudPanel } from '../shapes/fleet-utils'
import { FLEET_TOOL_DIMS, type FleetPanelType } from '../shapes/fleet-panel-registry'
import { panelPreview, type PanelRect } from '../shapes/fleet-placement'
import { dispatchFleetHudToggle } from '../wm/editor-host-bridge'
import { isFleetHudHidden } from '../wm/fleet-hud-state'

type ShapeChoice = FleetPanelType | 'cluster'
const choices: [ShapeChoice, string][] = [
  ['fleet-chat', 'Chat'], ['fleet-source-editor', 'Editor'],
  ['fleet-agents', 'Agents'], ['fleet-search', 'Search'],
  ['fleet-docview', 'Documents'], ['fleet-inbox', 'Inbox'],
  ['fleet-deck-library', 'Library'], ['fleet-notifications', 'Notifications'],
  ['cluster', 'Cluster'],
]

export function FleetShapesPicker() {
  const editor = useEditor()
  const slides = useContext(ProjectContext)?.format === 'slides'
  const readonly = useValue('read-only toolbar', () => editor.getIsReadonly(), [editor])
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [ghost, setGhost] = useState<PanelRect | null>(null)
  const cancel = useRef<() => void>(() => {})

  // DefaultToolbar puts its children in overflow. Append a sibling of its
  // color button instead, in the same vertical stack and at the same zoom.
  useLayoutEffect(() => {
    setToolbar(editor.getContainer().querySelector<HTMLElement>('.tlui-main-toolbar--vertical > .tlui-main-toolbar__inner'))
  }, [editor])

  useLayoutEffect(() => {
    const el = menu.current
    if (!anchor || !el || !button.current) return
    const { width, height } = el.getBoundingClientRect()
    el.style.left = Math.max(6, Math.min(window.innerWidth - 6 - width, anchor.right + 6)) + 'px'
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

  function drag(event: PointerEvent<HTMLButtonElement>, type: ShapeChoice) {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    event.stopPropagation()
    const { clientX, clientY, pointerId, currentTarget } = event
    currentTarget.setPointerCapture(pointerId)
    const preventSelection = (e: Event) => e.preventDefault()
    let preview: PanelRect | null = null
    const move = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return
      e.stopPropagation()
      const x = e.clientX, y = e.clientY
      if (!preview && Math.hypot(x - clientX, y - clientY) < 5) return
      if (type === 'cluster') {
        // Cluster lives on the paper, so its preview follows paper zoom.
        const zoom = editor.getZoomLevel()
        const w = CLUSTER_SIZE.w * zoom, h = CLUSTER_SIZE.h * zoom
        preview = { x: x - w / 2, y: y - h / 2, w, h }
      } else {
        if (!preview && isFleetHudHidden()) dispatchFleetHudToggle({ expanded: true })
        preview = panelPreview(editor, { x, y }, FLEET_TOOL_DIMS[type])
      }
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
        if (type === 'cluster') {
          const id = createShapeId()
          const point = editor.screenToPage(preview)
          editor.markHistoryStoppingPoint('place cluster')
          editor.createShape({ id, type: 'cluster' as any, x: point.x, y: point.y })
          editor.setCurrentTool('select')
          editor.select(id)
        } else {
          void createHudPanel(editor, type, preview)
        }
      }
    }
    cancel.current = stop
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', drop, true)
    window.addEventListener('pointercancel', stop, true)
    window.addEventListener('selectstart', preventSelection, true)
    currentTarget.addEventListener('lostpointercapture', stop)
  }

  if (!toolbar || readonly) return null
  return createPortal(<>
    <div className="tlui-main-toolbar__tools">
      <TldrawUiButton ref={button} type="tool" className="fleet-shapes-btn" title="Shapes" aria-haspopup="dialog" aria-expanded={!!anchor}
        onClick={e => { e.stopPropagation(); setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect()) }}>
        <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <rect x="1" y="1" width="5" height="5" rx="1"/><circle cx="12" cy="3.5" r="2.5"/>
          <rect x="1" y="10" width="5" height="5" rx="1"/><path d="M9 12.5h6M12 9.5v6"/>
        </svg>
      </TldrawUiButton>
    </div>
    {anchor && createPortal(<>
      {/* Keep the pressed button mounted so it retains pointer capture. */}
      <div className="fleet-shapes-palette" role="dialog" aria-label="Shapes" ref={menu}
        style={{ ...readabilityStyleVars(), visibility: ghost ? 'hidden' : undefined }}
        onPointerDown={e => e.stopPropagation()}>
        <strong>Drag a shape into place</strong>
        {choices.map(([type, label]) => type === 'fleet-deck-library' && !slides ? null :
          <button key={type} onPointerDown={e => drag(e, type)}>{label}</button>)}
      </div>
      {ghost && <div className="fleet-tool-ghost"
        style={{ left: ghost.x, top: ghost.y, width: ghost.w, height: ghost.h }}/>}
    </>, document.body)}
  </>, toolbar)
}
