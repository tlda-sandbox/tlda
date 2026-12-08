import type { TLShapeId } from 'tldraw'

// Where each paper label is printed (measured by LeanReadingLinks), for the
// circuit from the paper to its Paper ⇄ Lean column (LeanCircuit.tsx), and a
// change signal for anything the circuit draws from.

type Point = { shapeId: TLShapeId; x: number; y: number }
export const paperPoints = new Map<string, Point>()
const listeners = new Set<() => void>()
let current = 0
export const version = () => current
export const changed = () => { current++; listeners.forEach(listener => listener()) }
export const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const keyOf = (target: string, label: string) => `${target}\u0000${label}`

/** Where a label is printed on a paper page, in that page shape's own units. */
export function setPaperLeanPoints(shapeId: TLShapeId, target: string, points: { label: string; x: number; y: number }[]) {
  for (const [key, point] of paperPoints) if (point.shapeId === shapeId) paperPoints.delete(key)
  for (const point of points) paperPoints.set(keyOf(target, point.label), { shapeId, x: point.x, y: point.y })
  changed()
}
