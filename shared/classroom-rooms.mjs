// Which sync room is which layer, and who may enter it.
//
// The room name is a fact both halves need: the client builds it to open the
// right layer, and the server parses it to decide access. One encoding, in one
// place — two regexes that agree today are two that disagree after a rename.
//
// The decision itself is the unix file model (`shared/room-access.mjs`): each
// room below is spelled as an (owner, group, mode) triple by
// `roomMetadataFor`, each caller as a unified principal, and
// `evaluateRoomAccess` gives the single answer `/sync/:roomId`,
// `GET /api/rooms/capabilities`, recordings, and exports all share.

import { courseOfPersonId, evaluateRoomAccess, unifiedPrincipalFor } from './room-access.mjs'

export { ANONYMOUS_GRANTS, NOBODY, OPERATOR_PRINCIPAL, courseOfPersonId, evaluateRoomAccess, modeToAccess, normalizeMode, unifiedPrincipalFor } from './room-access.mjs'

const STUDENT_ROOM_MARKER = '::student::'
// The rooms the old marking overlay kept per answer: an instructor's draft and
// the student's returned copy, named `<submission room>::problem::<id>::…`.
// Marking is a sticky in the marker's own layer now, and returned stickies land
// in the student's. The marks in those rooms were dropped rather than carried
// over, and their names are still refused to everyone, because the rules below
// would otherwise read them as a book's open common layer.
const DROPPED_MARKING_ROOM_MARKER = '::problem::'
// One page of a published site. Every page of a static course site is the same
// document, and the reader opens each page alone at the canvas origin, so a
// layer keyed by the document alone shows ink drawn on one page over every
// other page. The page part keeps a layer on the page it was drawn on.
const PAGE_ROOM_MARKER = '::page::'

/**
 * A page's own layers within a book's: `<book room>::page::<file>`.
 *
 * The file is written URL- and path-safe without encoding the whole room
 * name, so a room name stays what it was everywhere it travels: every
 * character outside [A-Za-z0-9._-] becomes `~` and its two hex digits (`/` is
 * `~2f`, `~` itself `~7e`), which is reversible and has no `/` for the
 * server's room-directory check to refuse.
 */
export function pageRoomId(bookRoomId, file) {
  const safe = String(file).replace(/[^A-Za-z0-9._-]/g, c => `~${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
  return `${bookRoomId}${PAGE_ROOM_MARKER}${safe}`
}

/** The book a room belongs to: its name without any page part. */
export function bookRoomOf(roomId) {
  const room = String(roomId)
  const at = room.indexOf(PAGE_ROOM_MARKER)
  return at < 0 ? room : room.slice(0, at)
}

/** A student's own layer over a book: a coordinate on a book you already named. */
export function studentOverlayRoomId(bookRoomId, studentId) {
  return `${bookRoomId}${STUDENT_ROOM_MARKER}${studentId}`
}

/**
 * Whose private layer this room is, or null if it is not one.
 *
 * `lastIndexOf`, not `indexOf`: a student id cannot contain the marker but a
 * book's own room name is not ours to constrain, so the last occurrence is the
 * one that separates the two.
 *
 * `bookRoomId` is the book, without a page part: what owns the room and which
 * course it belongs to are facts about the book, not the page.
 */
export function studentOverlayRoomOwner(roomId) {
  const at = String(roomId).lastIndexOf(STUDENT_ROOM_MARKER)
  if (at < 0) return null
  const studentId = roomId.slice(at + STUDENT_ROOM_MARKER.length)
  return studentId ? { bookRoomId: bookRoomOf(roomId.slice(0, at)), studentId } : null
}

/** Whether this room is one of the old marking overlay's, whose marks were dropped. */
export function isDroppedMarkingRoom(roomId) {
  return String(roomId).includes(DROPPED_MARKING_ROOM_MARKER)
}

/**
 * What a caller may do with the annotation thread on one answer.
 *
 * The unix file model Skip gave, applied to one answer: the student's work
 * is owned by them (`student:<id>`) and grouped to the instructors of the
 * course (`instructors:<course>`, mode `rw/rw/-`), and a mark on it inherits
 * that owner and group — so "anyone replies to anything" falls out of group
 * membership instead of being encoded as a case. This is that evaluation
 * (`shared/room-access.mjs`) over the answer's metadata, kept as its own
 * entry point because a thread layer is a recording, not a room; it is no
 * longer a second answer, only a second spelling of the inputs.
 *
 * Separate from `classroomRoomAccess` below and deliberately not folded into
 * it: that function decides rooms, and a thread layer is a recording, not a
 * room. It is also what lets a returned sticky's recording be played by the
 * student it was returned to.
 *
 * Skip: *"its a thread anyone can reply to anything"*, and `bookLayers.ts` has
 * no access model at all — so within an answer there is nothing to arbitrate:
 * the two people the answer belongs to may both read every layer and add one.
 * "Anyone" is the answer's participants, which is what stops it meaning the
 * whole internet.
 *
 * What this replaces: these layers were reached through the recordings routes,
 * whose guard admitted only the operator. That encoded "only the instructor
 * authors and reads layers" — true when marking was one-way, false the moment
 * a student can reply, and it made the spec unbuildable rather than merely
 * inconvenient.
 *
 * Decided from the IDENTITY, not from the token. Skip: tokens carry identity,
 * and auth is granted to identities in the app — the unix model. So this takes
 * the resolved principal and never looks at a token level; what a caller may do
 * is a fact about who they are, and the token is only how they said so.
 *
 * Returns 'write' | 'deny'. There is no read-only case: being able to see a
 * layer and being able to answer it are the same right here.
 */
export function answerThreadAccess({
  principal = null,
  submissionOwnerId = null,
  courseId = null,
  isInstructorMember,
  unifiedPrincipal = null,
} = {}) {
  // An answer whose owner we could not resolve has no group either, and
  // gets nothing from anyone; the recordings route already refused an
  // instructor in that state, so this states its guard as the rule.
  if (!submissionOwnerId) return 'deny'
  const course = courseId || courseOfPersonId(submissionOwnerId)
  const unified = unifiedPrincipal || unifiedPrincipalFor(principal, { isInstructorMember, courseId: course })
  const access = evaluateRoomAccess(unified, {
    kind: 'submission',
    owner: `student:${submissionOwnerId}`,
    group: course ? `instructors:${course}` : 'instructors',
    ownerMode: 'rw',
    groupMode: 'rw',
    otherMode: '-',
  })
  // No read-only case: seeing a layer and answering it are the same right.
  return access === 'write' ? 'write' : 'deny'
}

/**
 * What a caller may do in a room.
 *
 * Decided from the IDENTITY, never from a token. Skip: tokens carry
 * identity, and auth is granted to identities in the app — the unix model.
 * So this takes the resolved principal (a student token resolving to a
 * student row, an instructor token to an instructor row, anything else
 * resolving to null) and a `isInstructorMember` predicate the caller answers
 * from the store. A shared secret has no members; membership is read off the
 * instructors table by the caller.
 *
 * Skip, on what needs gating at all: "we just need to make sure acces to student
 * jnfo is token gated." So the book and its common layer stay open to the world —
 * that is what makes a public course site possible, and a gate there would be
 * the defect rather than the caution. The only new refusal is on a student's
 * own layer.
 *
 *   nobody (no identity)       read  the book and its common layer;  denied a student's
 *   enrolled student identity  write the book and its common layer;  write their OWN
 *   instructor member          write everything
 *   operator (bearer token)    read  the book and its common layer;  denied a student's (the token is the shareable class link, so it grants nothing classroom)
 *   anyone                     denied the old marking overlay's rooms, whose marks were dropped
 *
 * Those rows are `roomMetadataFor`'s triples evaluated by
 * `evaluateRoomAccess`, not branches here: common `rw/rw/r` grouped to the
 * enrolled, private and submission `rw/rw/-` grouped to the instructors,
 * instructor-only `rw/rw/r` grouped to the instructors. Nobody's row is
 * the deployment's `anonymousGrant` (default 'read' at this pure layer;
 * the server supplies its configured value).
 *
 * "A student's" is two rooms, not one: their private overlay, which the room
 * name says, and the room of the work they handed in, which it does not. The
 * caller resolves the second from the submissions record and passes it as
 * `submissionOwnerId` — measured on the live course box, the shared class read
 * token was accepted into another student's submission room while the same
 * token was already refused that submission's documents over HTTP.
 *
 * Returns 'write' | 'read' | 'deny'.
 */
export function classroomRoomAccess({
  roomId,
  principal = null,
  submissionOwnerId = null,
  isInstructorMember = false,
  everybodyGrant = false,
  anonymousGrant,
  courseId = null,
  submissionCourseId = null,
  overlayCourseId = null,
  overlayOwnerKind = null,
  roomKind = null,
  roomMetadata = null,
  unifiedPrincipal = null,
} = {}) {
  // The old marking overlay's rooms hold marks that were dropped, not carried
  // over. Nobody reaches them, on any server: without this, a name that is
  // neither a submission nor a private layer reads as a book's open layer.
  if (isDroppedMarkingRoom(roomId)) return 'deny'

  // `everybodyGrant` is the pre-unix spelling of a deployment's anonymous
  // grant, kept for existing callers and tests: a server with nothing to
  // withhold writes every room. The server now passes `anonymousGrant`
  // ('write' | 'read' | 'none') from its own configuration instead — see
  // `evaluateRoomAccess`, where the grant names nobody alone, so an
  // identified classmate gains nothing from it. Skip, 2026-09-20: "on
  // servers without classroom grant a group containing literally everybody
  // rw on everything" is the dev-box member of that family ('write'); a
  // funnelled preview with a class on it says 'read' and withholds.
  if (everybodyGrant) return 'write'

  const metadata = roomMetadata || roomMetadataFor({
    roomId,
    submissionOwnerId,
    courseId,
    submissionCourseId,
    overlayCourseId,
    overlayOwnerKind,
    roomKind,
  })
  const unified = unifiedPrincipal || unifiedPrincipalFor(principal, {
    isInstructorMember,
    courseId: courseId || submissionCourseId || overlayCourseId,
  })
  return evaluateRoomAccess(unified, metadata, { anonymousGrant: anonymousGrant ?? 'read' })
}

/**
 * A room's unix triple: who owns it, which one group shares it, and the mode
 * each of owner / group / other gets. This is the whole per-room policy;
 * `evaluateRoomAccess` needs nothing else.
 *
 * - The book and its common (open class) layer: owned by the course itself,
 *   grouped to `enrolled:<course>`, `rw/rw/r` — enrolled students and their
 *   instructors write, the world reads. That openness is what makes a
 *   public course site possible. With no course on record the group is the
 *   un-suffixed `enrolled`, which every student principal carries.
 * - A student's private overlay (their *Mine*) and the room of the work
 *   they handed in: owned by `student:<id>`, grouped to
 *   `instructors:<course>`, `rw/rw/-` — theirs, their instructors', and
 *   nobody else's, not even to read.
 * - An instructor's *Mine* (the server passes `overlayOwnerKind` from the
 *   person tables): owned by `instructor:<id>`, same group, same mode.
 *   Without store knowledge the overlay owner defaults to a student id,
 *   which still decides correctly: a classmate never matches the
 *   instructors group, and the instructor reaches it through that group.
 * - An instructor-only layer (`roomKind: 'instructor-only'`, the board
 *   only instructors write on): grouped to `instructors:<course>`,
 *   `rw/rw/r` — instructors write, everyone else watches. No room name
 *   mints one yet; the predicate supports it so the layer kind is a mode
 *   choice, not new branching, when a name arrives.
 * - The old marking overlay's rooms: `dropped-marking`, denied to everyone
 *   on every server, operator included.
 */
export function roomMetadataFor({
  roomId,
  submissionOwnerId = null,
  courseId = null,
  submissionCourseId = null,
  overlayCourseId = null,
  overlayOwnerKind = null,
  roomKind = null,
} = {}) {
  if (isDroppedMarkingRoom(roomId)) {
    return { kind: 'dropped-marking', owner: null, group: null, ownerMode: '-', groupMode: '-', otherMode: '-' }
  }
  if (submissionOwnerId) {
    const course = submissionCourseId || courseId || courseOfPersonId(submissionOwnerId)
    return {
      kind: 'submission',
      owner: `student:${submissionOwnerId}`,
      group: course ? `instructors:${course}` : 'instructors',
      ownerMode: 'rw',
      groupMode: 'rw',
      otherMode: '-',
    }
  }
  const overlay = studentOverlayRoomOwner(roomId)
  if (overlay) {
    const course = overlayCourseId || courseId || courseOfPersonId(overlay.studentId)
    const ownerKind = overlayOwnerKind === 'instructor' ? 'instructor' : 'student'
    return {
      kind: 'private',
      owner: `${ownerKind}:${overlay.studentId}`,
      group: course ? `instructors:${course}` : 'instructors',
      ownerMode: 'rw',
      groupMode: 'rw',
      otherMode: '-',
    }
  }
  if (roomKind === 'instructor-only') {
    return {
      kind: 'instructor-only',
      owner: courseId ? `course:${courseId}` : 'course',
      group: courseId ? `instructors:${courseId}` : 'instructors',
      ownerMode: 'rw',
      groupMode: 'rw',
      otherMode: 'r',
    }
  }
  return {
    kind: 'common',
    owner: courseId ? `course:${courseId}` : 'course',
    group: courseId ? `enrolled:${courseId}` : 'enrolled',
    ownerMode: 'rw',
    groupMode: 'rw',
    otherMode: 'r',
  }
}
