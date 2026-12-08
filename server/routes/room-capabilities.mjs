import { Router } from 'express'

// `GET /api/rooms/capabilities` — what this caller may do in each named room,
// asked without opening a socket to find out.
//
// The client needs this to show the controls a layer actually permits
// (UI capability gating is PR 3's work; this is its evidence). The answer
// is only worth having if it cannot disagree with admission, so the router
// holds no rule of its own: the mounting server injects the very decision
// its `/sync/:roomId` gate runs (`roomAccessFor` on the writing server,
// the classroom backend's membership-checked wrapper on the standalone
// one), and this maps it over the asked rooms.
//
// Nothing about a room leaks past its capability string. A private layer
// the caller may not enter and a room that does not exist are both 'deny'
// or fall out of the same predicate; no owner, course, or existence bit is
// ever in the response, and a wrapper's refusal *reason* is deliberately
// dropped for the same reason. The response is per-identity, so it is
// never shared-cached.

const MAX_ROOMS_PER_REQUEST = 100
const MAX_ROOM_ID_LENGTH = 1024
const ACCESSES = new Set(['write', 'read', 'deny'])

/**
 * The room ids a capabilities query names, de-duplicated in order.
 *
 * `rooms` is the spelling the endpoint documents; `roomIds` and a singular
 * `roomId` are accepted as the same list, since all three name the same
 * fact and a client guessing the wrong one should get capabilities, not a
 * spelling lesson. Each value may repeat and may be comma-separated, with
 * each id percent-encoded by the client (the query parser has decoded it
 * by the time it gets here) — room ids carry `::` and `:` but never a
 * comma of their own.
 */
export function parseRoomIdList(query = {}) {
  const ids = []
  const seen = new Set()
  for (const key of ['rooms', 'roomIds', 'roomId']) {
    const raw = query?.[key]
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      if (typeof value !== 'string') continue
      for (const part of value.split(',')) {
        const id = part.trim()
        if (!id || seen.has(id)) continue
        seen.add(id)
        ids.push(id)
      }
    }
  }
  return ids
}

/**
 * The router, given the mounting server's own sync decision:
 * `accessFor(req, roomId)` returns 'write' | 'read' | 'deny' (or a
 * decision object carrying it as `.access`, whose other fields — a
 * refusal reason, say — stay server-side). Anything unrecognised fails
 * closed to 'deny': a capability the server cannot name is not one the
 * client may act on.
 */
export function createRoomCapabilitiesRouter({ accessFor } = {}) {
  if (typeof accessFor !== 'function') {
    throw new Error('Room capabilities require the mounting server\'s sync access decision (accessFor)')
  }
  const router = Router()
  router.get('/capabilities', (req, res) => {
    const roomIds = parseRoomIdList(req.query)
    if (!roomIds.length) {
      return res.status(400).json({
        error: 'Name the rooms to look up: ?rooms=<roomId>[,<roomId>…] (roomIds= is the same list)',
      })
    }
    if (roomIds.length > MAX_ROOMS_PER_REQUEST) {
      return res.status(400).json({
        error: `Too many rooms in one lookup: got ${roomIds.length}, at most ${MAX_ROOMS_PER_REQUEST} per request`,
      })
    }
    const tooLong = roomIds.find(id => id.length > MAX_ROOM_ID_LENGTH)
    if (tooLong) {
      return res.status(400).json({
        error: `A room id is too long: ${tooLong.length} characters, at most ${MAX_ROOM_ID_LENGTH}`,
      })
    }
    const capabilities = {}
    for (const roomId of roomIds) {
      const decision = accessFor(req, roomId)
      const access = typeof decision === 'string' ? decision : decision?.access
      capabilities[roomId] = ACCESSES.has(access) ? access : 'deny'
    }
    res.set('Cache-Control', 'private, no-store')
    return res.json({ capabilities })
  })
  return router
}
