/**
 * Gate on the stroke tools for the two-finger shape gesture. With the draw or
 * highlight tool active, two fingers on the docview neither move nor resize it.
 * Other fleet shapes keep the gesture.
 */
export function twoFingerShapeGestureSuppressed(shapeType: string, toolId: string): boolean {
  return shapeType === 'fleet-docview' && (toolId === 'draw' || toolId === 'highlight')
}
