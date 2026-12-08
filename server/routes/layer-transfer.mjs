import { Router } from 'express'
import { LayerTransferError, transferLayerShapes } from '../lib/layer-transfer.mjs'
import { StickyCopyError, copyStickyRecording } from './classroom-api.mjs'

// `POST /api/layers/transfer` — move or copy annotations between two layers,
// decided and executed on the server.
//
// The route owns exactly two things: the request's shape, and authorization.
// Authorization is the mounting server's own sync decision, injected the same
// way the capabilities route takes it, so a transfer is admitted by the
// predicate that admits sockets — strict room-level access, no second rule:
//
//   copy  read-or-write on the source AND write on the destination
//   move  write on both
//
// A refusal is 403 and touches neither store; it says what the operation
// needed, never what either room's verdict was, so nothing about a private
// room is learned from being refused entry to it. Syntax is refused before
// authorization (it can be answered without knowing any room exists), and a
// missing shape is only ever reported to a caller already admitted to read
// the room it named. Execution — descendants, recordings, assets, ordering,
// and the delete-after-verify commit — is `transferLayerShapes`.

const MAX_SHAPES_PER_TRANSFER = 500
const MAX_ROOM_ID_LENGTH = 1024
const MAX_SHAPE_ID_LENGTH = 256
const ACCESSES = new Set(['write', 'read', 'deny'])

function badRequest(message) {
  return new LayerTransferError(400, message)
}

function roomId(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw badRequest(`${field} is required and must name a room`)
  const id = value.trim()
  if (id.length > MAX_ROOM_ID_LENGTH) throw badRequest(`${field} is too long: ${id.length} characters, at most ${MAX_ROOM_ID_LENGTH}`)
  return id
}

function finiteNumber(value, field, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) throw badRequest(`transform.${field} must be a finite number (got ${JSON.stringify(value)})`)
  return value
}

/**
 * The request body, checked: `{ fromRoom, toRoom, shapeIds, op, transform? }`
 * where transform is the destination frame the client computed,
 * `{ scale?, dx?, dy?, toPageId? }`. Anything else is refused with what
 * arrived, so a malformed ask is distinguishable from a refused one.
 */
export function parseLayerTransferBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('A transfer needs a JSON body: { fromRoom, toRoom, shapeIds, op }')
  }
  const fromRoom = roomId(body.fromRoom, 'fromRoom')
  const toRoom = roomId(body.toRoom, 'toRoom')
  if (fromRoom === toRoom) throw badRequest(`fromRoom and toRoom are the same room (${fromRoom}); a transfer goes between two layers`)

  const { op, shapeIds, transform } = body
  if (op !== 'move' && op !== 'copy') throw badRequest(`op must be 'move' or 'copy' (got ${JSON.stringify(op ?? null)})`)
  if (!Array.isArray(shapeIds) || !shapeIds.length) throw badRequest('shapeIds must name at least one shape to transfer')
  if (shapeIds.length > MAX_SHAPES_PER_TRANSFER) {
    throw badRequest(`Too many shapes in one transfer: got ${shapeIds.length}, at most ${MAX_SHAPES_PER_TRANSFER} per request`)
  }
  for (const id of shapeIds) {
    if (typeof id !== 'string' || !id.startsWith('shape:') || id.length > MAX_SHAPE_ID_LENGTH) {
      throw badRequest(`shapeIds must be shape ids ('shape:…'); got ${JSON.stringify(id)}`)
    }
  }

  let parsedTransform = {}
  if (transform !== undefined) {
    if (!transform || typeof transform !== 'object' || Array.isArray(transform)) throw badRequest('transform must be an object: { scale?, dx?, dy?, toPageId? }')
    const unknown = Object.keys(transform).filter(key => !['scale', 'dx', 'dy', 'toPageId'].includes(key))
    if (unknown.length) throw badRequest(`transform takes scale, dx, dy and toPageId; unknown key(s): ${unknown.join(', ')}`)
    const scale = finiteNumber(transform.scale, 'scale', 1)
    if (scale <= 0) throw badRequest(`transform.scale must be positive (got ${scale})`)
    parsedTransform = {
      scale,
      dx: finiteNumber(transform.dx, 'dx', 0),
      dy: finiteNumber(transform.dy, 'dy', 0),
    }
    if (transform.toPageId !== undefined) {
      if (typeof transform.toPageId !== 'string' || !transform.toPageId.startsWith('page:')) {
        throw badRequest(`transform.toPageId must be a page id ('page:…'); got ${JSON.stringify(transform.toPageId)}`)
      }
      parsedTransform.toPageId = transform.toPageId
    }
  }
  return { fromRoom, toRoom, shapeIds: [...new Set(shapeIds)], op, transform: parsedTransform }
}

/**
 * The router, given the mounting server's sync decision (`accessFor`, as
 * the capabilities route takes it), where project recordings live
 * (`projectDir`, for re-scoping a sticky's recording the way Return does),
 * and the standalone backend's room guard (`assertRoom`, optional).
 */
export function createLayerTransferRouter({ accessFor, projectDir, assertRoom = null } = {}) {
  if (typeof accessFor !== 'function') {
    throw new Error('Layer transfer requires the mounting server\'s sync access decision (accessFor)')
  }
  if (typeof projectDir !== 'function') {
    throw new Error('Layer transfer requires the project directory its recordings are filed under (projectDir)')
  }
  const router = Router()
  router.post('/transfer', async (req, res) => {
    try {
      const { fromRoom, toRoom, shapeIds, op, transform } = parseLayerTransferBody(req.body)
      const access = roomIdToAccess => {
        const decision = accessFor(req, roomIdToAccess)
        const value = typeof decision === 'string' ? decision : decision?.access
        return ACCESSES.has(value) ? value : 'deny'
      }
      const fromAccess = access(fromRoom)
      const toAccess = access(toRoom)
      const allowed = op === 'move'
        ? fromAccess === 'write' && toAccess === 'write'
        : fromAccess !== 'deny' && toAccess === 'write'
      if (!allowed) {
        return res.status(403).json({
          error: op === 'move'
            ? 'A move needs write access to both layers; this one was refused and nothing was changed'
            : 'A copy needs read access to the layer it copies from and write access to the layer it copies to; this one was refused and nothing was changed',
        })
      }
      const result = await transferLayerShapes({
        fromRoom,
        toRoom,
        shapeIds,
        op,
        transform,
        assertRoom,
        rescopeRecording: (doc, recordingId, room) => {
          try {
            return copyStickyRecording(doc, recordingId, room, projectDir)
          } catch (error) {
            if (error instanceof StickyCopyError) throw new LayerTransferError(404, error.message)
            throw error
          }
        },
      })
      res.set('Cache-Control', 'private, no-store')
      return res.json({ ok: true, op, fromRoom, toRoom, ...result })
    } catch (error) {
      if (error instanceof LayerTransferError) {
        return res.status(error.status).json({ error: error.message, ...error.details })
      }
      console.error('[layers] transfer failed:', error)
      return res.status(500).json({ error: `The transfer failed: ${error.message}` })
    }
  })
  return router
}
