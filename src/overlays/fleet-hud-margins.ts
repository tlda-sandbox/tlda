import type { Editor, TLShapeId } from 'tldraw'
import { getPaperLeanSections, getVisiblePaperLeanSections } from '../paperLeanVisibility'
import { isMyFleetShape } from '../shapes/fleet-ownership'
import type { DocumentPageBounds } from '../shapes/fleet-layout-context'
import { fleetLayoutMarginSide } from '../shapes/fleet-layout-wrap'

export function fleetHudMarginScene(editor: Editor, document: DocumentPageBounds | null) {
  if (!document) return null
  const panels = editor.getCurrentPageShapes().filter(isMyFleetShape)
  let leftPanelEnd = -Infinity
  let rightPanelStart = Infinity
  for (const shape of panels) {
    const bounds = editor.getShapePageBounds(shape.id)
    if (!bounds) continue
    if (fleetLayoutMarginSide(shape) === 'right') rightPanelStart = Math.min(rightPanelStart, bounds.minX)
    else leftPanelEnd = Math.max(leftPanelEnd, bounds.maxX)
  }
  if (!Number.isFinite(rightPanelStart) && !panels.some(shape => shape.meta?.fleetMargin === 'left')) return null

  const edges = fleetDocumentEdges(editor, document)
  if (!edges) return null
  return { ...edges, leftPanelEnd: Number.isFinite(leftPanelEnd) ? leftPanelEnd : undefined, rightPanelStart }
}

export function fleetDocumentEdges(editor: Editor, document: DocumentPageBounds) {
  const leanIds = new Set(getPaperLeanSections(editor).map(section => section.shapeId))
  const paperBounds = document.pageShapes.flatMap(shape => {
    if (leanIds.has(shape.id) || shape.meta?.managedKind === 'page-column') return []
    const bounds = editor.getShapePageBounds(shape.id)
    return bounds ? [bounds] : []
  })
  if (paperBounds.length === 0) return null
  const paperLeft = Math.min(...paperBounds.map(bounds => bounds.minX))
  const paperRight = Math.max(...paperBounds.map(bounds => bounds.maxX))
  const currentPages = new Set(document.pageShapes.map(shape => shape.id))
  const leanBounds = getVisiblePaperLeanSections(editor).flatMap(section => {
    if (!currentPages.has(section.shapeId)) return []
    const bounds = editor.getShapePageBounds(section.shapeId as TLShapeId)
    return bounds ? [bounds] : []
  })
  return {
    document: {
      left: Math.min(paperLeft, ...leanBounds.map(bounds => bounds.minX)),
      right: Math.max(paperRight, ...leanBounds.map(bounds => bounds.maxX)),
    },
    paperRight,
    leanLeft: leanBounds.length ? Math.min(...leanBounds.map(bounds => bounds.minX)) : null,
  }
}
