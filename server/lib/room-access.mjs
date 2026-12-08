// What a caller may do in a sync room, worked out from the stores.
//
// The rule is the unix evaluation in `shared/classroom-rooms.mjs`
// (`classroomRoomAccess` over `roomMetadataFor`); this gathers what it
// needs — whose submission the room is, whose private layer it is and of
// which kind, whether the caller instructs that course, and what this
// deployment grants anonymous callers. Live sync asks it before admitting
// a socket, `GET /api/rooms/capabilities` answers with it, and so does
// anything else that lives in a room: a sticky's recording is in the layer
// it was written in, and is as visible as that layer. One gatherer, so
// those answers cannot drift apart.

import { classroomRoomAccess, studentOverlayRoomOwner } from '../../shared/classroom-rooms.mjs'
import { extractToken, getAnonymousGrant, isTokenGatingEnabled, resolveIdentity } from './auth.mjs'

/**
 * 'write' | 'read' | 'deny' for `principal` in `roomId`, a decoded room name.
 * `classroomStore` may be absent (a box with no classroom), in which case the
 * room's owner and the caller's membership are unknown. `principal` is a
 * classroom principal, the operator identity, a unified principal, or null
 * for nobody; `anonymousGrant` overrides the deployment's configured grant
 * (tests, and callers holding a config of their own).
 */
export function roomAccessFor({ roomId, principal = null, classroomStore = null, anonymousGrant } = {}) {
  const room = String(roomId)
  const submission = classroomStore
    ? (classroomStore.submissionDocumentOwner(room)
      || classroomStore.submissionDocumentOwner(room.replace(/^doc-/, '')))
    : null
  const overlay = studentOverlayRoomOwner(room)
  // Whose layer, and a student's or an instructor's: the id space is shared
  // (`<course>:<login>` in both tables), so the tables decide. Student
  // first, as before — a login present in both keeps its student reading.
  const overlayStudent = overlay && classroomStore ? classroomStore.getStudent(overlay.studentId) : null
  const overlayInstructor = overlay && classroomStore && !overlayStudent
    ? classroomStore.getInstructor(overlay.studentId)
    : null
  const overlayOwner = overlayStudent || overlayInstructor
  const privateCourse = submission?.courseId || overlayOwner?.courseId
  return classroomRoomAccess({
    roomId: room,
    principal,
    submissionOwnerId: submission?.studentId ?? null,
    submissionCourseId: submission?.courseId ?? null,
    overlayCourseId: overlayOwner?.courseId ?? null,
    overlayOwnerKind: overlayStudent ? 'student' : overlayInstructor ? 'instructor' : null,
    isInstructorMember: privateCourse
      ? classroomStore.isInstructorOf(principal, privateCourse)
      : overlay ? false
      : principal?.role === 'instructor' && principal.courseId
        ? !!classroomStore?.isInstructorOf(principal, principal.courseId)
        : false,
    anonymousGrant: anonymousGrant ?? getAnonymousGrant(),
  })
}

/**
 * Who this request is, for room purposes — the one resolution live sync and
 * the capabilities endpoint share.
 *
 * Classroom identity first, however it arrived: a per-person student or
 * instructor token (header, `classroomToken` query, first-party cookie), a
 * passkey or instructor browser session behind the same cookies — whatever
 * carrier, `resolveClassroomPrincipal` is the app's own resolver and its
 * answer stands. Only a caller with no classroom identity falls to the
 * bearer check, and only while gating is on: with it off, `resolveIdentity`
 * resolves *every* caller to the operator by construction, which would
 * silently override a deployment's stated `anonymousGrant` — the exact
 * confusion the explicit grant exists to end. Gate-off callers with no
 * classroom identity are nobody here, and the grant decides for them;
 * gate-on callers holding a configured token are the operator.
 */
export function resolveRoomPrincipal(req, { classroomStore = null, resolveClassroomPrincipal = null } = {}) {
  const classroomPrincipal = classroomStore && resolveClassroomPrincipal
    ? resolveClassroomPrincipal(req, classroomStore)
    : null
  if (classroomPrincipal) return classroomPrincipal
  if (isTokenGatingEnabled() && resolveIdentity(extractToken(req))?.kind === 'operator') {
    return { kind: 'operator', groups: [] }
  }
  return null
}
