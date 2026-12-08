// Moving or copying an annotation from one layer to another.
//
// Layers are separate sync rooms, so a transfer crosses stores. The client
// used to cross them itself: create in the destination editor, confirm the
// records appeared there, then delete from the source editor. That ordering
// is unsound against a read-only destination. A room that admits a session
// as read-only drops its writes without telling it, so the create lands only
// in the client's own optimistic store, the confirm reads that same store
// and passes, and the delete then removes the only real copies — a move to
// a layer the reader may look at but not write on silently destroys the
// annotation.
//
// The transfer therefore runs on the server (`POST /api/layers/transfer`),
// against the authoritative room stores, under the same access predicate
// that admits sync sockets. This module is now the client's half only: it
// names the two rooms, the selected shapes, and the relative frame between
// the layers, and it performs no local create or delete at all. A refused
// transfer bounces — the server's reason is surfaced and the selection is
// still exactly where it was, because no local write preceded the answer.
// An accepted one arrives through sync like any other writer's change.

import type { TLShapeId } from 'tldraw'

export class LayerMoveFailed extends Error {}
export class LayerCopyFailed extends Error {}

/**
 * The conversion between the two layers' coordinate frames.
 *
 * Build it from the WM with `wm.translate(point, sourceLayer, destinationLayer)`
 * — see `layerFrameConversion`. It is a required argument rather than an
 * optional one because the default it would otherwise have is the identity, and
 * the identity is exactly the assumption this exists to remove: it is right
 * today for classroom layers, which sit at the same origin, and it is right for
 * a reason nobody would restate when that stops being true.
 */
export type LayerFrameConversion = (point: { x: number; y: number }) => { x: number; y: number }

/** The identity, for two layers whose relative transform really is identity. */
export const sameFrame: LayerFrameConversion = point => point

/**
 * The relative transform between two layers, as a point conversion.
 *
 * This is the one place a transfer learns where the destination frame is,
 * and it asks the WM rather than assuming. `wm.translate` is the primitive that
 * composes the two layers' effective transforms, so the answer stays right when
 * one layer moves relative to the next.
 */
export function layerFrameConversion(
  wm: { translate(point: { x: number; y: number }, from: string, to: string): { x: number; y: number } },
  sourceLayerId: string,
  destinationLayerId: string,
): LayerFrameConversion {
  return point => wm.translate(point, sourceLayerId, destinationLayerId)
}

/** The frame half of a transfer request: where top-level shapes land. */
export interface LayerTransferTransform {
  scale: number
  dx: number
  dy: number
  toPageId?: string
}

/**
 * A point conversion stated as the numbers a request can carry.
 *
 * Layer transforms in the WM are an offset and a uniform scale, so three
 * probe points determine the conversion — and also prove it is one of
 * those. A conversion that shears, rotates, or scales the axes differently
 * cannot be stated in this form, and is refused here rather than silently
 * approximated into a transfer that puts the annotation somewhere else.
 */
export function frameTransformForConversion(
  toDestinationFrame: LayerFrameConversion,
): Omit<LayerTransferTransform, 'toPageId'> {
  const origin = toDestinationFrame({ x: 0, y: 0 })
  const east = toDestinationFrame({ x: 100, y: 0 })
  const south = toDestinationFrame({ x: 0, y: 100 })
  const scaleX = (east.x - origin.x) / 100
  const scaleY = (south.y - origin.y) / 100
  const tolerance = 1e-6
  const axisAligned = Math.abs(east.y - origin.y) <= tolerance && Math.abs(south.x - origin.x) <= tolerance
  const uniform = Math.abs(scaleX - scaleY) <= tolerance
  if (!axisAligned || !uniform || !(scaleX > 0) || ![origin.x, origin.y, scaleX].every(Number.isFinite)) {
    throw new LayerMoveFailed('the layers’ relative transform is not a plain offset and scale, so a transfer cannot state where annotations land')
  }
  return { scale: scaleX, dx: origin.x, dy: origin.y }
}

/** One transfer, as the server is asked to perform it. */
export interface LayerTransferRequest {
  fromRoom: string
  toRoom: string
  shapeIds: string[]
  op: 'move' | 'copy'
  transform: LayerTransferTransform
}

/** The server's answer: what left the source, and what it is called now. */
export interface LayerTransferResult {
  ok: boolean
  op: 'move' | 'copy'
  fromRoom: string
  toRoom: string
  transferredIds: string[]
  createdIds: string[]
  idMap?: Record<string, string>
}

/**
 * How a transfer request reaches the server. A parameter so the bounce on
 * refusal can be tested without a network: what matters here is not the
 * fetch, it is that nothing local is created or deleted around it.
 */
export type LayerTransferTransport = (body: LayerTransferRequest) => Promise<LayerTransferResult>

export interface LayerTransferArgs {
  fromRoom: string
  toRoom: string
  ids: TLShapeId[]
  toDestinationFrame: LayerFrameConversion
  /** The destination editor's current page, when that layer is open here. */
  toPageId?: string
}

async function transferShapesToLayer(
  transport: LayerTransferTransport,
  args: LayerTransferArgs,
  op: 'move' | 'copy',
  Failed: typeof LayerMoveFailed,
): Promise<TLShapeId[]> {
  if (args.ids.length === 0) return []
  if (args.fromRoom === args.toRoom) {
    throw new Failed('the selection is already on that layer')
  }
  let transform: LayerTransferTransform
  try {
    transform = {
      ...frameTransformForConversion(args.toDestinationFrame),
      ...(args.toPageId ? { toPageId: args.toPageId } : {}),
    }
  } catch (error) {
    throw error instanceof Failed ? error : new Failed((error as Error).message)
  }
  try {
    const result = await transport({
      fromRoom: args.fromRoom,
      toRoom: args.toRoom,
      shapeIds: [...args.ids],
      op,
      transform,
    })
    return result.createdIds as TLShapeId[]
  } catch (error) {
    // The bounce. The server refused (or never answered), its message says
    // why, and the selection stays on the layer it was on: this function
    // made no local write for it to be rescued from.
    if (error instanceof Failed) throw error
    throw Object.assign(new Failed((error as Error).message), {
      status: (error as { status?: unknown }).status,
    })
  }
}

/**
 * Move shapes to another layer, by asking the server to move them.
 *
 * Returns the ids now on the destination (a move keeps a shape's id — it is
 * the same annotation on another layer). Throws `LayerMoveFailed` with the
 * server's reason when the move is refused; nothing local has been created
 * or deleted either way, so a refusal loses nothing.
 */
export function moveShapesToLayer(
  transport: LayerTransferTransport,
  args: LayerTransferArgs,
): Promise<TLShapeId[]> {
  return transferShapesToLayer(transport, args, 'move', LayerMoveFailed)
}

/**
 * Copy shapes onto another layer, by asking the server to copy them.
 *
 * The copies get fresh ids on the server, unlike a move: a copy is a second
 * annotation, and two annotations sharing one id collide the day either is
 * moved into the other's room. Returns the copies' ids. Throws
 * `LayerCopyFailed` on refusal, again with nothing changed locally.
 */
export function copyShapesToLayer(
  transport: LayerTransferTransport,
  args: LayerTransferArgs,
): Promise<TLShapeId[]> {
  return transferShapesToLayer(transport, args, 'copy', LayerCopyFailed)
}
