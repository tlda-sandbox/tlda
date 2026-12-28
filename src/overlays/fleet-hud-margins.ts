import type { Editor, TLShapeId } from 'tldraw'
import { compareColumnRightEdge, isCompareColumnShape } from '../besidePaperRestack'
import { getPaperLeanSections, getVisiblePaperLeanSections } from '../paperLeanVisibility'
import { isMyFleetShape } from '../shapes/fleet-ownership'
import type { DocumentPageBounds } from '../shapes/fleet-layout-context'
import { fleetLayoutMarginSide } from '../shapes/fleet-layout-wrap'
import { fleetHudNearMarginFarEdge } from './fleet-hud-anchor'

export function fleetHudMarginScene(editor: Editor, document: DocumentPageBounds | null) {
  if (!document) return null
  const left = []
  let rightPanelStart = Infinity
  for (const shape of editor.getCurrentPageShapes().filter(isMyFleetShape)) {
    const bounds = editor.getShapePageBounds(shape.id)
    if (!bounds) continue
    if (fleetLayoutMarginSide(shape) === 'right') rightPanelStart = Math.min(rightPanelStart, bounds.minX)
    else left.push({ shape, bounds })
  }
  if (!left.length && !Number.isFinite(rightPanelStart)) return null

  const edges = fleetDocumentEdges(editor, document)
  if (!edges) return null
  // Panels from before the margins were recorded don't say which side they are
  // on, and one of them may stand past the document.
  const near = fleetHudNearMarginFarEdge(left.filter(panel => !fleetLayoutMarginSide(panel.shape))
    .map(({ shape, bounds }) => ({ bounds, offset: shape.meta?.fleetLayoutOffset as { x: number; y: number } | undefined })),
  edges.document.left, 'x')
  const ends = left.flatMap(({ shape, bounds }) => near === undefined || fleetLayoutMarginSide(shape) ? [bounds.maxX] : [])
  if (near !== undefined) ends.push(near)
  return { ...edges, leftPanelEnd: ends.length ? Math.max(...ends) : undefined, rightPanelStart }
}

export function fleetDocumentEdges(editor: Editor, document: DocumentPageBounds) {
  const leanIds = new Set(getPaperLeanSections(editor).map(section => section.shapeId))
  const paperBounds = document.pageShapes.flatMap(shape => {
    if (leanIds.has(shape.id) || isCompareColumnShape(shape)) return []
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
      right: Math.max(paperRight, compareColumnRightEdge(editor) ?? paperRight, ...leanBounds.map(bounds => bounds.maxX)),
    },
    paperRight,
    leanLeft: leanBounds.length ? Math.min(...leanBounds.map(bounds => bounds.minX)) : null,
  }
}
