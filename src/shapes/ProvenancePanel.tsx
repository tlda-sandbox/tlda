import { useEffect, useState } from 'react'
import { useEditor, useValue } from 'tldraw'
import { useProvenanceMode } from '../useProvenanceMode'
import {
  ProvenanceDetail,
  STATUS_COLORS,
  STATUS_LABELS,
} from './UnderstandingLineShape'
import { RIBBON_SHAPE_ID, ribbonBands, type RibbonBand } from '../ribbonInteraction'
import './provenance-overlays.css'

type ActiveSpan = {
  seg: RibbonBand
}

function StatusBadge({ status }: { status: RibbonBand['status'] }) {
  return (
    <span className="provenance-status-badge" style={{ background: STATUS_COLORS[status] }}>
      {STATUS_LABELS[status]}
    </span>
  )
}

function ProvenanceCardBody({ active }: {
  active: ActiveSpan
}) {
  return (
    <>
      <div className="provenance-card-header">
        <StatusBadge status={active.seg.status} />
      </div>
      {active.seg.mark ? (
        <ProvenanceDetail mark={active.seg.mark} />
      ) : (
        <div className="provenance-muted">no provenance recorded</div>
      )}
    </>
  )
}

export function ProvenancePanel() {
  const mode = useProvenanceMode()
  const editor = useEditor()
  const [lastActive, setLastActive] = useState<ActiveSpan | null>(null)

  const hoveredSpan = useValue('provenance-panel-hovered-span', () => {
    const ribbon = editor.getShape(RIBBON_SHAPE_ID)
    if (!ribbon || editor.getHoveredShapeId() !== ribbon.id) return null
    const relY = editor.inputs.currentPagePoint.y - ribbon.y
    const seg = ribbonBands(editor, true).find((band) => relY >= band.y1 && relY <= band.y2)
    return seg ? { seg } : null
  }, [editor])

  useEffect(() => {
    if (hoveredSpan) setLastActive(hoveredSpan)
  }, [hoveredSpan])

  if (mode !== 'panel') return null

  return (
    <div
      className="provenance-panel"
      style={{
        position: 'fixed',
        top: 64,
        right: 12,
        width: 300,
        pointerEvents: 'auto',
        zIndex: 110,
      }}
    >
      {lastActive ? (
        <ProvenanceCardBody active={lastActive} />
      ) : (
        <div className="provenance-muted">hover a ribbon span</div>
      )}
    </div>
  )
}
