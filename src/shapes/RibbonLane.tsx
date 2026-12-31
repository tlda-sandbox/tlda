import { react, useEditor, useValue } from 'tldraw'
import { useEffect, useRef, useState, useCallback } from 'react'
import type { SvgDocument } from '../loaders/types'
import { useProvenanceMode } from '../useProvenanceMode'
import { RibbonHistory } from './RibbonHistory'
import { ribbonBandAt, ribbonOthers } from '../ribbonInteraction'
import { fetchCheckoutTags } from '../historyStore'
import type { CheckoutTag } from '../historyVersions'
import { timeShort } from '../../shared/time-short.mjs'
import { ProvenanceDetail, STATUS_COLORS, HIGHLIGHT_TO_STATUS } from './UnderstandingLineShape'
import type { LineStatus } from './UnderstandingLineShape'
import {
  RIBBON_LANE_WIDTH,
  RIBBON_LANE_X,
  ribbonHitWidthScreen,
  ribbonStripesWidth,
} from './ribbon-geometry'

/** The day a named version is from; its name says the rest. */
const dayOf = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(new Date(at).getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) })

export function RibbonLane({ document }: { document: SvgDocument }) {
  const editor = useEditor()
  const mode = useProvenanceMode()
  const [tooltipY, setTooltipY] = useState<number | null>(null)
  const [pointed, setPointed] = useState<{ x: number; y: number; band: NonNullable<ReturnType<typeof ribbonBandAt>> } | null>(null)
  // The names people have given versions, asked for the first time somebody points at a stripe.
  const [names, setNames] = useState<Record<string, CheckoutTag> | null>(null)
  const asked = useRef(false)

  const style = useValue('ribbon-lane-style', () => {
    const pageShapes = editor.getCurrentPageShapes().filter((s: any) => s.type === 'svg-page')
    if (pageShapes.length === 0) return null

    let minY = Infinity, maxY = -Infinity
    for (const s of pageShapes) {
      const b = editor.getShapePageBounds(s.id)
      if (!b) continue
      if (b.minY < minY) minY = b.minY
      if (b.maxY > maxY) maxY = b.maxY
    }
    if (minY === Infinity) return null

    const topLeft = editor.pageToScreen({ x: RIBBON_LANE_X, y: minY })
    const bottomRight = editor.pageToScreen({ x: RIBBON_LANE_X + RIBBON_LANE_WIDTH, y: maxY })

    const width = bottomRight.x - topLeft.x
    const height = bottomRight.y - topLeft.y
    if (width < 1 || height < 1) return null

    return {
      left: topLeft.x,
      top: topLeft.y,
      width,
      height,
    }
  }, [editor])

  const isDrawingTool = useValue('lane-drawing', () => {
    const tool = editor.getCurrentToolId()
    return tool === 'highlight' || tool === 'draw' || tool === 'eraser'
  }, [editor])

  const activeHighlightColor = useValue('lane-hl-color', () => {
    const tool = editor.getCurrentToolId()
    if (tool !== 'highlight') return null
    return (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || null
  }, [editor])

  const targetStatus = activeHighlightColor ? HIGHLIGHT_TO_STATUS[activeHighlightColor] : undefined

  const isOverUnderstandingLine = useCallback((screenY: number) => {
    const pagePoint = editor.screenToPage({ x: 1, y: screenY })
    const margin = 5
    for (const s of editor.getCurrentPageShapes()) {
      if ((s.type as string) !== 'understanding-line') continue
      const bounds = editor.getShapePageBounds(s.id)
      if (!bounds) continue
      if (pagePoint.y >= bounds.minY - margin && pagePoint.y <= bounds.maxY + margin) return true
    }
    return false
  }, [editor])

  const onMouseMove = useCallback((e: React.MouseEvent) => {
    const band = ribbonBandAt(editor, editor.screenToPage({ x: e.clientX, y: e.clientY }))
    setPointed(band?.mark ? { x: e.clientX, y: e.clientY, band } : null)
    if (band?.mark && !asked.current) {
      asked.current = true
      fetchCheckoutTags(document.name).then(tags => setNames(Object.fromEntries(tags.map(tag => [tag.hash, tag]))), () => setNames({}))
    }
    if (isOverUnderstandingLine(e.clientY)) {
      setTooltipY(null)
    } else {
      setTooltipY(e.clientY)
    }
  }, [isOverUnderstandingLine, editor, document.name])

  const onMouseLeave = useCallback(() => { setTooltipY(null); setPointed(null) }, [])
  // The card is about what is beside it: it goes when the page moves, and at a finger's next touch, which leaves nothing the way a mouse does.
  const open = pointed !== null
  useEffect(() => {
    if (!open) return
    const close = () => setPointed(null)
    const from = editor.getCamera()
    const stop = react('ribbon card', () => { const { x, y, z } = editor.getCamera(); if (x !== from.x || y !== from.y || z !== from.z) close() })
    const touch = (event: PointerEvent) => { if (event.pointerType !== 'mouse') close() }
    window.addEventListener('pointerdown', touch, true)
    return () => { stop(); window.removeEventListener('pointerdown', touch, true) }
  }, [editor, open])
  const stripes = useValue('ribbon-stripes-width', () => ribbonStripesWidth(ribbonOthers()) * editor.getZoomLevel(), [editor])

  if (!style) return null

  const showTooltip = tooltipY !== null && targetStatus && targetStatus !== 'unchecked'
  const hitWidth = Math.max(ribbonHitWidthScreen(style.width), style.width + stripes)
  const mark = !isDrawingTool && (mode === 'off' || mode === 'hover') ? pointed?.band.mark : undefined
  const tag = mark && names?.[mark.approvedAtCommit], at = tag?.at ?? pointed?.band.versionAt
  const version = mark && (tag ? [tag.name, at && dayOf(at)].filter(Boolean).join(', ') : at ? timeShort(at) : undefined)

  return (
    <>
      <div
        className="ribbon-lane"
        style={{
          position: 'fixed',
          left: style.left,
          top: style.top,
          width: style.width,
          height: style.height,
          borderRadius: 1,
          pointerEvents: 'none',
          zIndex: 0,
        }}
      />
      {/* Wider invisible hit area for hover detection — disabled while drawing */}
      {!isDrawingTool && (mode === 'hover' && document.name === import.meta.env.VITE_TLDA_PROVENANCE_PROJECT
        ? <RibbonHistory paper={document} lane={style} hitWidth={hitWidth} />
        : (
        <div
          style={{
            position: 'fixed',
            left: style.left + style.width - hitWidth,
            top: style.top,
            width: hitWidth,
            height: style.height,
            pointerEvents: 'auto',
            zIndex: 0,
            cursor: 'default',
          }}
          onMouseMove={onMouseMove}
          onMouseLeave={onMouseLeave}
        />
      ))}
      {mark && (
        <div
          data-ribbon-hover
          style={{
            position: 'fixed', left: style.left + style.width + 8, top: pointed!.y, transform: 'translateY(-50%)',
            display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 3,
            background: 'rgba(30,30,30,0.95)', padding: '4px 7px', borderRadius: 4, pointerEvents: 'none', zIndex: 100,
          }}
        >
          <StatusBadge status={pointed!.band.status} />
          <ProvenanceDetail mark={mark} version={version} />
        </div>
      )}
      {showTooltip && (
        <div
          style={{
            position: 'fixed',
            left: (style.left ?? 0) + 8,
            top: tooltipY,
            transform: 'translateY(-50%)',
            display: 'flex',
            alignItems: 'center',
            gap: 3,
            background: 'rgba(30,30,30,0.9)',
            padding: '3px 6px',
            borderRadius: 4,
            pointerEvents: 'none',
            whiteSpace: 'nowrap',
            zIndex: 100,
          }}
        >
          <StatusBadge status={targetStatus!} />
        </div>
      )}
    </>
  )
}

function StatusBadge({ status, arrow }: { status: LineStatus; arrow?: boolean }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
      {arrow && <span style={{ color: '#999', fontSize: 10 }}>→</span>}
      <span style={{
        background: STATUS_COLORS[status],
        color: '#fff',
        fontSize: 10,
        fontWeight: 600,
        padding: '1px 5px',
        borderRadius: 3,
        lineHeight: '14px',
        whiteSpace: 'nowrap',
      }}>
        {status}
      </span>
    </span>
  )
}
