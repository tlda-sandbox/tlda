import type { Box, Editor, TLShape } from 'tldraw'

/** The shapes a screenshot draws: the requested ones, or whatever touches the area. */
export function screenshotShapes(
  editor: Pick<Editor, 'getCurrentPageShapes' | 'getShapePageBounds'>,
  area: Box,
  { shapeIds = [], shapeTypes = [] }: { shapeIds?: string[]; shapeTypes?: string[] },
): TLShape[] {
  const requested = shapeIds.length > 0 || shapeTypes.length > 0
  return editor.getCurrentPageShapes().filter(shape =>
    (!requested || shapeIds.includes(shape.id) || shapeTypes.includes(shape.type)) &&
    !!editor.getShapePageBounds(shape.id)?.collides(area))
}
