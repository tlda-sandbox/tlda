// Moving or copying annotations between two layers (sync rooms), on the server.
//
// The client used to do this itself: create in the destination editor, check
// the records appeared there, then delete from the source editor. That
// ordering cannot survive a read-only destination — a sync session the room
// admitted as read-only drops the create without telling the client, the
// local check reads the client's own optimistic store and passes, and the
// delete then removes the only real copies. Losses like that announce
// themselves nowhere, which is why the transfer lives here instead: one
// authorization decision (the route's, made with the same predicate live
// sync admits sockets by), then writes against the authoritative room
// stores in an order where the source is touched only after the destination
// holds the shapes and has been read back holding them.
//
// The commit order, and what each failure leaves behind:
//
//   validate → re-scope recordings → write destination → verify → delete source (move)
//
// A failure before the destination write touches neither store (recording
// copies already made are orphaned files beside their originals, unreferenced
// by any shape). A failure deleting the source after a verified destination
// write leaves the shapes in both rooms — a visible duplicate, never a loss —
// and the error says which ids those are.

import { createBindingId, createShapeId } from '@tldraw/tlschema'
import { getIndicesAbove } from '@tldraw/utils'
import { isLockedSourceCard } from '../../shared/document-shape-schemas.mjs'
import { assertTypedRoomRecord, deleteShape, getOrCreateRoom, getRoomRecords } from './sync-rooms.mjs'

/** A refusal the route can answer with directly: status, message, state. */
export class LayerTransferError extends Error {
  constructor(status, message, details = {}) {
    super(message)
    this.name = 'LayerTransferError'
    this.status = status
    this.details = details
  }
}

const RECORDING_ID = /^[A-Za-z0-9_-]{1,128}$/

/**
 * The records a transfer of `shapeIds` carries: the named shapes, every
 * descendant below them (a frame or group takes its contents), the asset
 * records those shapes reference, and the bindings whose two ends both
 * travel. A binding to a shape staying behind is left behind with it — on
 * a move it keeps pointing at the room the shape left, which the sync layer
 * already treats as unbound there, exactly as a client-side move left it.
 */
export function collectTransferSet(records, shapeIds) {
  const byId = new Map(records.map(record => [record.id, record]))
  const shapes = new Map()
  const missing = []
  const queue = []
  for (const id of shapeIds) {
    const record = byId.get(id)
    if (!record || record.typeName !== 'shape') missing.push(id)
    else queue.push(record)
  }
  if (missing.length) return { missing }
  while (queue.length) {
    const shape = queue.shift()
    if (shapes.has(shape.id)) continue
    shapes.set(shape.id, shape)
    for (const record of records) {
      if (record.typeName === 'shape' && record.parentId === shape.id && !shapes.has(record.id)) queue.push(record)
    }
  }
  const assets = new Map()
  for (const shape of shapes.values()) {
    const assetId = shape.props?.assetId
    if (typeof assetId === 'string' && byId.get(assetId)?.typeName === 'asset') assets.set(assetId, byId.get(assetId))
  }
  const bindings = records.filter(record =>
    record.typeName === 'binding' && shapes.has(record.fromId) && shapes.has(record.toId))
  return { shapes: [...shapes.values()], assets: [...assets.values()], bindings, missing: [] }
}

/** The page transferred top-level shapes land on in the destination room. */
function destinationPageId(destRecords, toPageId) {
  if (toPageId) return toPageId
  const pages = destRecords
    .filter(record => record.typeName === 'page')
    .sort((a, b) => String(a.index ?? '').localeCompare(String(b.index ?? '')))
  return pages[0]?.id || 'page:page'
}

/**
 * Fresh ordering indices for one parent group, above whatever the
 * destination already holds under that parent. A shape's source index
 * orders it against siblings that are not coming with it, so it is never
 * carried across; shapes transferred together keep their relative order by
 * being indexed in source-index order.
 */
function freshIndices(destRecords, parentId, count) {
  const held = destRecords
    .filter(record => record.typeName === 'shape' && record.parentId === parentId && typeof record.index === 'string')
    .map(record => record.index)
    .sort()
  return getIndicesAbove(held.length ? held[held.length - 1] : null, count)
}

/**
 * What to write into the destination for one source shape — the server's
 * half of the placement the client frame conversion used to apply shape by
 * shape. A top-level shape's position is converted through the layer
 * transform and it is re-parented to the destination page; a shape nested
 * in another transferred shape keeps its offset, which is relative to a
 * parent travelling with it; one nested in something staying behind joins
 * the destination page (converted like a top-level shape) rather than
 * dangling into the source room's tree. A move keeps the shape's id — it
 * is the same annotation on another layer; a copy mints one.
 */
function placedShape(shape, { idMap, toPageId, transform, index }) {
  const placed = structuredClone(shape)
  placed.id = idMap.get(shape.id)
  const nestedInTransfer = typeof shape.parentId === 'string' && idMap.has(shape.parentId)
  if (nestedInTransfer) {
    placed.parentId = idMap.get(shape.parentId)
  } else {
    placed.parentId = toPageId
    placed.x = shape.x * transform.scale + transform.dx
    placed.y = shape.y * transform.scale + transform.dy
  }
  placed.index = index
  return placed
}

// Personal notebook layers live on the reader's device. They use the same
// placement as a room transfer, with the paper's identity transform.
export function placeLayerShapes(set, destRecords, {
  op = 'copy', transform = {}, recordingCopies = new Map(),
  destIds = new Set(destRecords.map(record => record.id)),
} = {}) {
  const frame = { scale: transform.scale ?? 1, dx: transform.dx ?? 0, dy: transform.dy ?? 0 }
  // Fresh ids on a copy, kept ids on a move; parents and binding ends are
  // remapped through the same table either way.
  const idMap = new Map()
  for (const shape of set.shapes) {
    if (op === 'move') { idMap.set(shape.id, shape.id); continue }
    let fresh = createShapeId()
    while (destIds.has(fresh) || [...idMap.values()].includes(fresh)) fresh = createShapeId()
    idMap.set(shape.id, fresh)
  }
  const toPageId = destinationPageId(destRecords, transform.toPageId || null)
  const bySourceOrder = [...set.shapes].sort((a, b) => String(a.index ?? '').localeCompare(String(b.index ?? '')))
  const indicesByParent = new Map()
  const placedShapes = bySourceOrder.map(shape => placedShape(shape, {
    idMap,
    toPageId,
    transform: frame,
    index: null,
  }))
  placedShapes.forEach((placed, i) => {
    if (!indicesByParent.has(placed.parentId)) {
      const siblings = placedShapes.filter(candidate => candidate.parentId === placed.parentId)
      indicesByParent.set(placed.parentId, freshIndices(destRecords, placed.parentId, siblings.length))
    }
    placed.index = indicesByParent.get(placed.parentId).shift()
    const copiedRecording = recordingCopies.get(bySourceOrder[i].id)
    if (copiedRecording) placed.props = { ...placed.props, recordingId: copiedRecording }
  })
  const placedBindings = set.bindings.map(binding => ({
    ...structuredClone(binding),
    id: op === 'move' ? binding.id : createBindingId(),
    fromId: idMap.get(binding.fromId),
    toId: idMap.get(binding.toId),
  }))
  return { placedShapes, placedBindings, idMap }
}

/** Puts records into a live room the way its other server writers do. */
async function putRecords(roomId, records) {
  for (const record of records) assertTypedRoomRecord(record, roomId)
  const room = await getOrCreateRoom(roomId)
  await room.updateStore(store => {
    for (const record of records) {
      const pageId = record.parentId
      if (typeof pageId === 'string' && pageId.startsWith('page:') && !store.get(pageId)) {
        store.put({ id: pageId, typeName: 'page', name: 'Page 1', index: 'a1', meta: {} })
      }
      store.put(record)
    }
  })
  return records.map(record => record.id).filter(id => room.getRecord(id))
}

/**
 * Transfer `shapeIds` from one room to another. Authorization is the
 * caller's (the route runs the room predicate first and touches neither
 * store on refusal); everything after it is here.
 *
 * `transform` is the layers' relative frame as the client computed it:
 * `{ scale, dx, dy }` applied to a top-level shape's origin, plus the
 * optional `toPageId`. `rescopeRecording(doc, recordingId, roomId)` copies
 * a sticky's recording under the destination room and answers with the
 * copy's id; it throws when the recording is not there to copy.
 * `assertRoom(roomId)` is the standalone backend's room-directory guard.
 */
export async function transferLayerShapes({
  fromRoom,
  toRoom,
  shapeIds,
  op,
  transform = {},
  rescopeRecording = null,
  assertRoom = null,
} = {}) {
  assertRoom?.(fromRoom)
  assertRoom?.(toRoom)

  const [sourceRecords, destRecords] = await Promise.all([
    getRoomRecords(fromRoom, null),
    getRoomRecords(toRoom, null),
  ])
  const set = collectTransferSet(sourceRecords, [...new Set(shapeIds)])
  if (set.missing.length) {
    throw new LayerTransferError(404,
      `${set.missing.length} of the named shapes are not in ${fromRoom}: ${set.missing.join(', ')}`,
      { missingIds: set.missing })
  }

  // A move keeps ids, so an id the destination already holds would be
  // overwritten by the write. Refuse before anything is re-scoped or written.
  const destIds = new Set(destRecords.map(record => record.id))
  if (op === 'move') {
    const collisions = [...set.shapes, ...set.bindings].map(record => record.id).filter(id => destIds.has(id))
    if (collisions.length) {
      throw new LayerTransferError(409,
        `${collisions.length} of the shapes are already in ${toRoom} under the same id: ${collisions.join(', ')}`,
        { conflictingIds: collisions })
    }
    // Deleting a locked source card is refused by the room store; finding
    // that out after the destination write would leave a duplicate, so it
    // is found out now, while refusing still costs nothing.
    const locked = set.shapes.filter(shape => isLockedSourceCard(shape)).map(shape => shape.id)
    if (locked.length) {
      throw new LayerTransferError(409,
        `${locked.length} of the shapes are locked source cards, which only their reader may move: ${locked.join(', ')}`,
        { conflictingIds: locked })
    }
  }

  // Re-scope recordings before any shape is written: a sticky in the
  // destination must never name a recording the destination's readers
  // cannot play. The copy keeps the conversation whole (nested stickies and
  // preludes travel inside it); what is minted here, one fresh recording per
  // transferred sticky, refers only to recordings of its own.
  const recordingCopies = new Map()
  for (const shape of set.shapes) {
    if (shape.type !== 'av-sticky') continue
    const recordingId = String(shape.props?.recordingId || '')
    const doc = String(shape.props?.doc || '')
    if (!RECORDING_ID.test(recordingId) || !doc) continue
    if (typeof rescopeRecording !== 'function') {
      throw new LayerTransferError(500, `Recording ${recordingId} cannot be re-scoped into ${toRoom}: recording copies are not configured on this server`)
    }
    try {
      recordingCopies.set(shape.id, rescopeRecording(doc, recordingId, toRoom))
    } catch (error) {
      throw new LayerTransferError(404, `Recording ${recordingId} cannot travel with its sticky: ${error.message}`, { shapeId: shape.id })
    }
  }

  const { placedShapes, placedBindings, idMap } = placeLayerShapes(set, destRecords, {
    op, transform, recordingCopies, destIds,
  })
  const placedAssets = set.assets
    .filter(asset => !destIds.has(asset.id))
    .map(asset => structuredClone(asset))

  const createdIds = [...placedShapes.map(shape => shape.id), ...placedBindings.map(binding => binding.id)]
  const written = await putRecords(toRoom, [...placedAssets, ...placedShapes, ...placedBindings])
  const unwritten = createdIds.filter(id => !written.includes(id))
  if (unwritten.length) {
    // The destination did not take everything it was handed. Take back what
    // it did take so the failure leaves both rooms as they were, then say so.
    for (const id of written) {
      try { await deleteShape(toRoom, id) } catch { /* the report below names what remains */ }
    }
    const destRoom = await getOrCreateRoom(toRoom)
    const remaining = createdIds.filter(id => destRoom.getRecord(id))
    throw new LayerTransferError(500,
      `${unwritten.length} of ${createdIds.length} records did not reach ${toRoom}; ${remaining.length} could not be taken back`,
      { createdIds: remaining, transferredIds: set.shapes.map(shape => shape.id) })
  }

  const transferredIds = set.shapes.map(shape => shape.id)
  if (op === 'move') {
    const remainingSourceIds = []
    for (const record of [...set.bindings, ...set.shapes]) {
      try { await deleteShape(fromRoom, record.id) } catch { remainingSourceIds.push(record.id) }
    }
    if (remainingSourceIds.length) {
      const sourceRoom = await getOrCreateRoom(fromRoom)
      const stillThere = remainingSourceIds.filter(id => sourceRoom.getRecord(id))
      if (stillThere.length) {
        throw new LayerTransferError(500,
          `The shapes reached ${toRoom} but ${stillThere.length} could not be removed from ${fromRoom}; they are now on both layers`,
          { createdIds, transferredIds, remainingSourceIds: stillThere })
      }
    }
  }

  return {
    transferredIds,
    createdIds: placedShapes.map(shape => shape.id),
    idMap: Object.fromEntries(idMap),
    bindingIds: placedBindings.map(binding => binding.id),
    assetIds: placedAssets.map(asset => asset.id),
  }
}
