import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { Editor, TLShapePartial } from 'tldraw'
import { subscribePref } from '../preferences'
import { getFleetNudgeStrengthPx, getLayoutReadabilityTokens, readabilityStyleVars } from '../readabilityProfile'
import { hudPanels, hudPlacement, panelPosition, rememberHudPlacement, type HudPlacement } from '../shapes/fleet-placement'
import { deviceLayouts, readingLayout, recallLayout, storeLayout } from '../shapes/fleet-layout-slots'
import type { FleetMarginSide } from '../shapes/fleet-layout-wrap'

type Position = { left: number; top: number; width: number }

function clampPosition(pos: Position): Position {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(pos.width, Math.max(280, vw - 24))
  return {
    width,
    left: Math.max(12, Math.min(pos.left, vw - width - 12)),
    top: Math.max(12, Math.min(pos.top, Math.max(12, vh - 120))),
  }
}

function initialPosition(): Position {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(580, Math.max(280, vw - 24))
  const estimatedHeight = Math.min(440, vh - 32)
  return clampPosition({
    width,
    left: vw < 640 ? 12 : 24,
    top: Math.max(16, vh - estimatedHeight - 64),
  })
}

function Overview({ editor, view }: { editor: Editor; view: HudPlacement }) {
  const { left, right } = view.edges
  const panels = hudPanels(editor, view.origins)
  const space = Math.max(540, ...panels.map(p => p.w)) + 80
  const x = Math.min(left - space, ...panels.map(p => p.x - 30))
  const y = Math.min(0, ...panels.map(p => p.y - 30))
  const w = Math.max(right + space, ...panels.map(p => p.x + p.w + 30)) - x
  const h = Math.max(window.innerHeight, ...panels.map(p => p.y + p.h + 30)) - y
  const [move, setMove] = useState<{ id: string; x: number; y: number } | null>(null)
  const drag = useRef<{ id: string; x: number; y: number; scale: number } | null>(null)
  const { marginGap } = getLayoutReadabilityTokens(editor.getViewportScreenBounds())
  const target = (value: number, edge: number, scale: number) =>
    Math.abs(value - edge) * scale < getFleetNudgeStrengthPx() ? edge : value

  return <svg viewBox={[x, y, w, h].join(' ')} className="fleet-layout-map" aria-label="Move panels between margins">
    <rect x={left} y={0} width={right-left} height={window.innerHeight} fill="var(--border-base)"/>
    <text x={(left+right)/2} y={window.innerHeight/2} textAnchor="middle" fill="currentColor" fontSize={42}>Document</text>
    {panels.map(p => {
      const moving = move?.id === p.shape.id
      const label = String(p.shape.type).replace('fleet-', '').replace('source-editor', 'editor')
      return <g key={p.shape.id} data-panel={label} transform={`translate(${moving ? move.x : p.x} ${moving ? move.y : p.y})`}
        onPointerDown={e => {
          if (e.button !== 0 || !e.isPrimary) return
          const scale = e.currentTarget.getScreenCTM()?.a
          if (!scale) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { id: p.shape.id, x: e.clientX - p.x * scale, y: e.clientY - p.y * scale, scale }
        }}
        onPointerMove={e => {
          const start = drag.current
          if (!start || start.id !== p.shape.id || !e.isPrimary) return
          const { scale } = start
          const dx = (e.clientX - start.x) / scale
          const dy = (e.clientY - start.y) / scale
          setMove({ id: start.id,
            x: target(dx, dx + p.w/2 < (left+right)/2 ? left - p.w - marginGap : right + marginGap, scale),
            y: Math.max(0, Math.min(window.innerHeight - p.h, target(dy, p.y, scale))) })
        }}
        onPointerCancel={() => { drag.current = null; setMove(null) }}
        onPointerUp={() => {
          drag.current = null
          if (!moving) return
          const next = panelPosition(view, { ...p, x: move.x, y: move.y })
          editor.markHistoryStoppingPoint()
          rememberHudPlacement(editor, view)
          editor.updateShape({ id: p.shape.id, type: p.shape.type, ...next, meta: { ...p.shape.meta, ...next.meta } } as TLShapePartial)
          setMove(null)
        }}>
        <rect width={p.w} height={p.h} rx={10} fill="var(--surface)" stroke="var(--accent)" strokeWidth={moving ? 7 : 3}/>
        <text x={p.w/2} y={p.h/2} textAnchor="middle" dominantBaseline="central" fill="currentColor"
          fontSize={Math.min(48, p.w * 1.5 / label.length, p.h * .6)}>{label}</text>
      </g>
    })}
  </svg>
}

export function FleetLayoutOptions({ editor, hasLean, close }: {
  editor: Editor; hasLean: boolean; close: () => void
}) {
  const panel = useRef<HTMLElement>(null)
  const [pos, setPos] = useState(initialPosition)
  const drag = useRef<{ id: number; x: number; y: number; pos: Position } | null>(null)
  const [side, setSide] = useState<FleetMarginSide>('left')
  const slots = useSyncExternalStore(subscribePref, deviceLayouts)
  const view = hudPlacement(editor)

  useLayoutEffect(() => { panel.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    const onResize = () => setPos(clampPosition)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  function startDrag(e: React.PointerEvent<HTMLElement>) {
    if (e.button !== 0 || !e.isPrimary || (e.target as Element).closest('button')) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    panel.current?.focus({ preventScroll: true })
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, pos }
  }
  function moveDrag(e: React.PointerEvent<HTMLElement>) {
    const start = drag.current
    if (!start || e.pointerId !== start.id) return
    setPos(clampPosition({
      ...start.pos,
      left: start.pos.left + (e.clientX - start.x),
      top: start.pos.top + (e.clientY - start.y),
    }))
  }

  return createPortal(<section
    ref={panel}
    className="fleet-layout-options"
    aria-label="Custom layouts"
    tabIndex={-1}
    style={{ ...readabilityStyleVars(), left: pos.left, top: pos.top, width: pos.width }}
    onPointerDown={e => e.stopPropagation()}
    onWheel={e => e.stopPropagation()}
    onTouchStart={e => e.stopPropagation()}
    onPointerMove={moveDrag}
    onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) drag.current = null }}
    onKeyDown={e => {
      e.stopPropagation()
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); close() }
    }}
  >
    <header onPointerDown={startDrag}>
      <strong>Move panels between margins</strong>
      <button type="button" onClick={close}>Done</button>
    </header>
    {view ? <>
      <Overview editor={editor} view={view}/>
      <section><strong>Reading layout</strong>
        <select aria-label="Margin" value={side} onChange={e => setSide(e.target.value as FleetMarginSide)}>
          <option value="left">Left of paper</option>
          <option value="right">{view.leanLeft === null ? 'Right of paper' : 'Right of Lean'}</option>
        </select>
        {(['Chat', 'Editor', 'Stack'] as const).map(mode =>
          <button key={mode} type="button" onClick={() => { readingLayout(editor, mode, side); close() }}>
            {mode === 'Stack' ? 'Chat over editor' : mode}
          </button>)}
        {hasLean && <button type="button" onClick={() => { readingLayout(editor, 'Lean', 'right'); close() }}>Lean</button>}
      </section>
      <section><strong>Saved on this device</strong>
        {[1,2,3].map(i => <span key={i}>
          {slots[i] && <button type="button" onClick={() => { recallLayout(editor, i); close() }}>Recall {i}</button>}
          <button type="button" onClick={() => storeLayout(editor, i)}>{slots[i] ? 'Update' : 'Save'} {i}</button>
          {slots[i] && <button type="button" aria-label={`Clear slot ${i}`} title={`Clear slot ${i}`} onClick={() => storeLayout(editor, i, true)}>×</button>}
        </span>)}
      </section>
    </> : <p>Side margins are available with the HUD open on a vertical document.</p>}
  </section>, document.body)
}
