// The unix half of room access: a principal, a room's (owner, group, mode),
// and the one evaluation of the two.
//
// This file knows nothing about room names, stores, tokens, or HTTP. The
// room-name side (`shared/classroom-rooms.mjs`) turns a room into its
// metadata and calls here; the server side (`server/lib/room-access.mjs`)
// resolves who is calling and what deployment granted anonymous callers.
// Keeping the evaluation pure is what lets `/sync/:roomId` and
// `GET /api/rooms/capabilities` be proved to agree: both run this function
// over the same inputs, and the tests compare them directly.
//
// A mode is exactly one of '-' (nothing), 'r' (read), 'rw' (read + write).
// There is deliberately no write-only or append bit in this layer: tldraw
// sync has no per-shape ACL to express one with, and homework submission —
// the one flow that sounds like append — is a server-validated endpoint
// writing into the student's own room, not a room mode.

/** The grant a deployment makes to a caller with no identity at all. */
export const ANONYMOUS_GRANTS = Object.freeze(['write', 'read', 'none'])

/** A caller with no identity: no classroom principal, no operator token. */
export const NOBODY = Object.freeze({ id: 'nobody', kind: 'nobody', groups: Object.freeze([]) })

/** The box's own operator, admitted by a configured bearer token. Groups
 * stay empty, as in `server/lib/auth.mjs`: a shared secret has no members,
 * so it can hold no classroom group. */
export const OPERATOR_PRINCIPAL = Object.freeze({ id: 'operator', kind: 'operator', groups: Object.freeze([]) })

/**
 * The course half of a person id (`<course>:<login>`), or null when the id
 * carries none. Students and instructors are both keyed this way by the
 * classroom store; bare ids in older tests simply have no course, and the
 * generic group names below are what they match.
 */
export function courseOfPersonId(personId) {
  const value = String(personId || '')
  const at = value.indexOf(':')
  return at > 0 ? value.slice(0, at) : null
}

/** One mode string, checked. Anything else is a programming error, loudly. */
export function normalizeMode(mode, field = 'mode') {
  if (mode === '-' || mode === 'r' || mode === 'rw') return mode
  throw new TypeError(`room access ${field} must be '-', 'r' or 'rw' (got ${JSON.stringify(mode)})`)
}

/** What a mode permits, in the vocabulary every caller already speaks. */
export function modeToAccess(mode) {
  return normalizeMode(mode) === 'rw' ? 'write' : mode === 'r' ? 'read' : 'deny'
}

/**
 * One principal shape for every way of calling.
 *
 * In: whatever the caller resolved — a classroom principal
 * (`{ role: 'student', studentId, courseId }` or the instructor twin), the
 * operator identity from the bearer check (`{ kind: 'operator' }`), an
 * already-unified `{ id, groups }`, or null for nobody.
 *
 * Out: `{ id, kind, groups }` where `id` is `student:<personId>`,
 * `instructor:<personId>`, `operator`, or `nobody`. A student's groups are
 * `enrolled` and `enrolled:<course>`; a *verified* instructor member's are
 * `instructors`, `instructors:<course>`, and the two enrolled groups (an
 * instructor writes the class's common layer through the enrolled group,
 * exactly as a student does). The un-suffixed group names are what a room
 * whose course is unknown carries, so a courseless room and a courseless
 * caller still meet; a room with a known course names the suffixed group
 * and only that course's people match it.
 *
 * `isInstructorMember` is the store's answer for the room's course, passed
 * by the caller that can check it: group membership is read off the
 * instructors table, never off the role string alone. `true` verifies the
 * instructor for `courseId` (the room's course when the caller knows it,
 * else their own); `false` withholds every instructor group, so an
 * instructor of another course lands on `otherMode` like any stranger.
 * Left undefined it means the caller has no store answer to give and the
 * role alone stands — only `answerThreadAccess`'s legacy contract uses
 * that, behind a route guard that checks membership itself.
 */
export function unifiedPrincipalFor(principal = null, { isInstructorMember, courseId = null } = {}) {
  if (!principal) return NOBODY
  if (principal.kind === 'operator') return OPERATOR_PRINCIPAL
  // Already unified: keep the caller's id and groups verbatim.
  if (typeof principal.id === 'string' && Array.isArray(principal.groups)) {
    return {
      id: principal.id,
      kind: principal.kind || (principal.id === 'nobody' ? 'nobody' : 'unified'),
      groups: [...principal.groups],
    }
  }
  if (principal.role === 'student' && principal.studentId) {
    const course = principal.courseId || courseOfPersonId(principal.studentId) || courseId
    return {
      id: `student:${principal.studentId}`,
      kind: 'student',
      groups: ['enrolled', ...(course ? [`enrolled:${course}`] : [])],
    }
  }
  if (principal.role === 'instructor') {
    const course = courseId || principal.courseId || courseOfPersonId(principal.instructorId)
    const verified = isInstructorMember === true || isInstructorMember === undefined
    return {
      id: principal.instructorId ? `instructor:${principal.instructorId}` : 'instructor',
      kind: 'instructor',
      groups: verified
        ? ['instructors', ...(course ? [`instructors:${course}`] : []), 'enrolled', ...(course ? [`enrolled:${course}`] : [])]
        : [],
    }
  }
  // A resolved identity of no room-relevant kind: somebody with a name and
  // no grant of their own. Distinct from nobody so an anonymous grant (or
  // its absence) never decides for a caller who did identify themselves.
  return { id: 'unknown', kind: 'unknown', groups: [] }
}

/**
 * Evaluate `(principal, metadata) -> 'write' | 'read' | 'deny'`, the unix way:
 * the owner gets `ownerMode`, a group member gets `groupMode`, everyone else
 * gets `otherMode`. Two callers need stating against that table:
 *
 * - The operator is *inside* it, at `otherMode`. A configured bearer token
 *   admits its holder to the box, and that token is also the shareable
 *   class link every reader holds — so it must grant nothing classroom:
 *   measured by the sync wire test, the public link reads the book and is
 *   refused a student's layer. Root-in-rooms would hand that layer to
 *   everyone the link was ever sent to. The box's owner writes rooms as
 *   who they are there — an instructor by their per-person token, or, on a
 *   gate-off dev box, through the anonymous grant below.
 * - Nobody is decided by the deployment's `anonymousGrant`: 'write' is the
 *   dev box (whoever reaches it owns it), 'none' refuses even the open
 *   book, and 'read' — the default here — is plain unix evaluation, which
 *   for nobody is always `otherMode`. The grant names anonymous callers
 *   only; an identified student on a 'write' box still cannot enter a
 *   classmate's layer, because their access is a fact about who they are.
 */
export function evaluateRoomAccess(unified, metadata, { anonymousGrant = 'read' } = {}) {
  if (!metadata) return 'deny'
  if (!ANONYMOUS_GRANTS.includes(anonymousGrant)) {
    throw new TypeError(`anonymousGrant must be 'write', 'read' or 'none' (got ${JSON.stringify(anonymousGrant)})`)
  }
  const ownerMode = normalizeMode(metadata.ownerMode, 'ownerMode')
  const groupMode = normalizeMode(metadata.groupMode, 'groupMode')
  const otherMode = normalizeMode(metadata.otherMode, 'otherMode')
  if (metadata.kind === 'dropped-marking') return 'deny'
  const caller = unified && typeof unified.id === 'string' && Array.isArray(unified.groups) ? unified : NOBODY
  if (caller.kind === 'nobody') {
    if (anonymousGrant === 'none') return 'deny'
    if (anonymousGrant === 'write') return 'write'
    return modeToAccess(otherMode)
  }
  if (metadata.owner && caller.id === metadata.owner) return modeToAccess(ownerMode)
  if (metadata.group && caller.groups.includes(metadata.group)) return modeToAccess(groupMode)
  return modeToAccess(otherMode)
}
