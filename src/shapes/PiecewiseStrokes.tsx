/**
 * The pen and the highlighter, painting a mark whose words have wrapped as one
 * stroke for each line of text. tldraw joins a stroke's pieces, which draws a
 * diagonal across the words between them.
 */
import { createElement, type ReactElement } from 'react'
import { DrawShapeUtil, HighlightShapeUtil, type SvgExportContext, type TLDrawShape, type TLHighlightShape } from 'tldraw'
import { strokesOf } from '../penLines'

// tldraw paints a highlighter stroke with hooks, so each piece is its own component.
const piece = ({ paint }: { paint: () => ReactElement }) => paint()

function pieces<T extends TLDrawShape | TLHighlightShape>(shape: T, paint: (shape: T) => ReactElement) {
  return <>{strokesOf(shape).map((stroke, i) => createElement(piece, { key: i, paint: () => paint(stroke) }))}</>
}

function outline<T extends TLDrawShape | TLHighlightShape>(shape: T, trace: (shape: T) => Path2D) {
  const strokes = strokesOf(shape)
  if (strokes.length === 1) return trace(shape)
  const path = new Path2D()
  for (const stroke of strokes) path.addPath(trace(stroke))
  return path
}

export class PenShapeUtil extends DrawShapeUtil {
  override component(shape: TLDrawShape) { return pieces(shape, stroke => super.component(stroke)) }
  override getIndicatorPath(shape: TLDrawShape) { return outline(shape, stroke => super.getIndicatorPath(stroke)) }
  override toSvg(shape: TLDrawShape, ctx: SvgExportContext) { return pieces(shape, stroke => super.toSvg(stroke, ctx)) }
}

export class HighlighterShapeUtil extends HighlightShapeUtil {
  // Suppress the default hover/selection indicator on highlight shapes —
  // it draws a blue path outline that competes with our text glow effect
  override indicator() { return null }
  override component(shape: TLHighlightShape) { return pieces(shape, stroke => super.component(stroke)) }
  override backgroundComponent(shape: TLHighlightShape) { return pieces(shape, stroke => super.backgroundComponent(stroke)) }
  override getIndicatorPath(shape: TLHighlightShape) { return outline(shape, stroke => super.getIndicatorPath(stroke)) }
  override toSvg(shape: TLHighlightShape, ctx: SvgExportContext) { return pieces(shape, stroke => super.toSvg(stroke, ctx)) }
  override toBackgroundSvg(shape: TLHighlightShape, ctx: SvgExportContext) { return pieces(shape, stroke => super.toBackgroundSvg(stroke, ctx)) }
}
