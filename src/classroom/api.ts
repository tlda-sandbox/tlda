import { ACTIVE_CONFIG, DATABASE_HTTP } from '../activeConfig'
import { privateCredentials } from './privateTransport'
import { readClassroomToken, type ClassroomAccount } from './classroomToken'
import type { LayerTransferRequest, LayerTransferResult } from './moveBetweenLayers'

export type GradingStatus = 'ungraded' | 'graded' | 'returned'
export interface Assignment {
  solutionsLocked?: boolean
  /** Whether a solution page actually exists on the server and is open to this viewer. */
  solutionsReady?: boolean
  /** When the solution opens to the class; null when the homework has no due date. */
  solutionsOpenAt?: string | null
 id: string; courseId: string; title: string; dueAt: string | null; solutionsDocKey?: string; solutionsVersion?: string; templateDocKey?: string; templateVersion?: string; sourceDocKey?: string; handoutDocKey?: string; bookPageFile?: string; submission?: Submission | null }
export interface StatusCell { assignmentId: string; state: 'not-submitted' | GradingStatus; studentId?: string; contentRef?: string; submittedAt?: string; gradingStatus?: GradingStatus; buildStatus?: string; buildAt?: string | null; pagePath?: string | null; received?: boolean; buildFailed?: boolean; late?: boolean; pressedAt?: string | null }
/** Work that was taken although something about it was odd, until an instructor says where it belongs. */
export interface WaitingHandIn { archiveFile: string; assignmentId: string; studentId: string; displayName: string; universityLogin?: string; submittedAt: string; pressedAt?: string | null; problem: string; likelyStudentId: string | null }
export type StudentLayerScope = 'student' | 'common'
export interface StatusRow { id: string; displayName: string; universityLogin?: string; layerScope: StudentLayerScope; assignments: StatusCell[]; onClassList?: boolean }
// One shape for both sides of the asymmetry: an instructor's `rows` are the
// whole class, a student's are their own single row. The server narrows it —
// the page does not filter, and there is nothing here it could filter with.
export interface CourseStatus { course: { id: string; title: string }; assignments: Assignment[]; rows: StatusRow[]; counts: Record<string, number>; notJoined?: { name: string; email: string }[]; withoutPlace?: { id: string; title: string; outAt: string; dueAt: string }[]; needsSorting?: WaitingHandIn[]; viewer?: { role: 'instructor' | 'student' } }
export interface FeedbackMark { id: string; title: string; text: string; attached: boolean; visibility: 'instructor-draft' | 'returned' }
export interface ProblemAnswer { studentId: string; displayName: string; layerScope: StudentLayerScope; contentRef: string; gradingStatus: GradingStatus; anchor: string | null; pagePath: string | null }
export interface ProblemsView { assignment: Assignment; problems: { problemId: string; answers: ProblemAnswer[] }[] }
export interface Submission { assignmentId: string; studentId: string; contentRef: string; submittedAt: string; gradingStatus: GradingStatus; feedback: FeedbackMark[]; answerIds?: string[]; pagePath: string | null; archiveFile?: string | null; handIns?: HandIn[] }
/** One hand-in, kept as it was: every one a student has made for a homework, newest first. */
export interface HandIn { archiveFile: string; submittedAt: string; pagePath: string | null; buildFailed: boolean }
export interface RegisteredStudent { student: { id: string; courseId: string; displayName: string; preferredName?: string; pronouns?: string | null; layerScope: StudentLayerScope }; enrollmentToken: string }
export interface DeviceTransfer { transferUrl: string; qrSvg: string; expiresAt: string }
export interface InstructorHandoff { handoffUrl: string; expiresAt: string }
export interface RepairLink { student: { id: string; displayName: string }; repairUrl: string; qrSvg: string; expiresAt: string }
export interface ClassroomPasskey { id: string; label: string; rpId: string; transports: string[]; createdAt: string }
export interface PasskeyRegisterOptions {
  challenge: string
  rp: { id: string; name: string }
  user: { id: string; name: string; displayName: string }
  pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>
  timeout: number
  attestation: AttestationConveyancePreference
  authenticatorSelection: AuthenticatorSelectionCriteria
  excludeCredentials?: Array<{ id: string; type: 'public-key'; transports?: string[] }>
}
export interface PasskeyAuthenticateOptions {
  challenge: string
  rpId: string
  timeout: number
  userVerification: UserVerificationRequirement
  allowCredentials?: Array<{ id: string; type: 'public-key'; transports?: string[] }>
}
export interface PasskeyAuthResult {
  role: 'student' | 'instructor'
  account: ClassroomAccount
  enrollmentToken?: string
  student?: RegisteredStudent['student']
  instructor?: { id: string; courseId: string; displayName: string }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return requestAt<T>(`${DATABASE_HTTP}/api/classroom${path}`, init)
}

/** The same credentialed request, at an API root outside `/api/classroom`. */
async function requestAt<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await classroomResponse(url, init)
  return response.json()
}

async function classroomResponse(url: string, init?: RequestInit) {
  const classroomToken = readClassroomToken()
  const response = await fetch(url, {
    // The classroom identity may ride as the HttpOnly cookie — the
    // instructor's after the handoff redeem — and a bare fetch sends neither
    // the header nor the cookie. The URL names DATABASE_HTTP, so the cookie
    // travels only while the page is served from that origin. From a static
    // host the request is cross-origin and carries the student token header
    // only; the instructor cookie needs credentialed CORS (a named origin and
    // Allow-Credentials on the server), which is not built.
    credentials: privateCredentials(url),
    ...init,
    headers: {
      ...(classroomToken ? { 'x-tlda-student-token': classroomToken } : {}),
      ...(init?.headers || {}),
    },
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    // An archive refusal carries its reasons as `problems` — the declaring
    // document, the missing file, that nothing was accepted. The summary
    // alone ("This archive cannot be marked yet.") hides exactly what the
    // student has to fix, so the server's own strings ride along. Every
    // other failure keeps its single current message.
    const problems = Array.isArray(body.problems)
      ? body.problems.filter((problem: unknown) => typeof problem === 'string')
      : []
    // The status rides along so a caller can tell "no classroom sign-in" (401)
    // from a failure; the message alone cannot say which.
    throw Object.assign(new Error([body.error || `HTTP ${response.status}`, ...problems].join(' ')), { status: response.status })
  }
  return response
}

export interface Classmate {
  profileId: string
  name: string
  picture?: string | null
  pronouns?: string | null
}

export function classroomProfiles(courseId: string) {
  const root = `/profiles/${encodeURIComponent(courseId)}`
  const person = (id: string) => `${root}/people/${encodeURIComponent(id)}`
  const options = { cache: 'no-store', redirect: 'error' } as const
  return {
    instructors: () => request<{ names: string[] }>(`${root}/instructors`, options),
    faces: () => request<{ students: Classmate[] }>(`${root}/faces`, options),
    classmate: (id: string) => request<Classmate>(person(id), options),
    picture: async (id: string, signal: AbortSignal) =>
      (await classroomResponse(`${DATABASE_HTTP}/api/classroom${person(id)}/picture`, { ...options, signal })).blob(),
    mine: () => request<Classmate>(`${root}/me`, options),
    save: (name: string, pronouns: string) => request<Classmate>(`${root}/me`, {
      ...options, method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, pronouns }),
    }),
    upload: (body: Blob, token?: string) => request<Classmate>(`${root}/me/picture`, {
      ...options, method: 'PUT', body, keepalive: Boolean(token),
      headers: token ? { 'x-tlda-student-token': token } : {},
    }),
    remove: () => request<Classmate>(`${root}/me/picture`, { ...options, method: 'DELETE' }),
  }
}

/** Wait until the server holds this shape in this room, for up to `ms`. */
export async function shapeArrived(roomId: string, shapeId: string, ms = 20_000): Promise<void> {
  const url = `${DATABASE_HTTP}/api/rooms/${encodeURIComponent(roomId)}/shapes/${encodeURIComponent(shapeId)}`
  let problem = 'it has not arrived'
  for (const end = Date.now() + ms; ;) {
    try {
      if ((await requestAt<{ held: boolean }>(url)).held) return
      problem = 'it has not arrived'
    } catch (error) {
      // A class server from before it could be asked.
      if ((error as { status?: number }).status === 404) return
      problem = (error as Error).message
    }
    if (Date.now() > end) throw new Error(`the class server doesn’t have it yet (${problem}). Keep this page open and save again.`)
    await new Promise(resolve => setTimeout(resolve, 300))
  }
}

export type ClassroomIdentity =
  // `displayName` is the name the student registered under. Optional because a
  // principal resolver is free not to carry one, and a badge with no name says
  // nothing rather than saying "undefined".
  | { role: 'student'; studentId: string; courseId: string; displayName?: string; preferredName: string; pronouns?: string | null }
  // `preferredName` is null for a course that has none recorded. It is a display
  // string and nothing else in the instructor path reads it, so its absence must
  // not cost the caller their identity — the badge already shows no badge rather
  // than an empty name.
  | { role: 'instructor'; instructorId: string; courseId: string; displayName?: string; preferredName: string | null; pronouns?: string | null }

export function classroomDraftHref(assignmentId: string): string {
  const base = DATABASE_HTTP ? DATABASE_HTTP.replace(/\/+$/, '') : ''
  const url = `${base}/classroom/assignments/${encodeURIComponent(assignmentId)}/draft`
  const token = readClassroomToken()
  if (!token || !base || typeof window === 'undefined') return url
  try {
    // A cross-origin reader (e.g. GitHub Pages -> Classroom backend) authenticates
    // API fetches via `x-tlda-student-token`, not a first-party SameSite=Lax cookie
    // on the backend. Carry the token on the top-level navigation so the backend
    // promotes it to the first-party cookie and redirects to the clean URL.
    if (new URL(base, window.location.href).origin !== window.location.origin) {
      return `${url}?classroomToken=${encodeURIComponent(token)}`
    }
  } catch { /* keep bare URL if base cannot be parsed */ }
  return url
}

export const classroomApi = {
  browserAccounts: (courseId: string) => request<{ accounts: ClassroomAccount[] }>(`/courses/${encodeURIComponent(courseId)}/browser-accounts`),
  switchBrowserAccount: (courseId: string, options: { id?: string; token?: string }) =>
    request<{ account: ClassroomAccount }>(`/courses/${encodeURIComponent(courseId)}/browser-accounts`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'switch', ...options }),
    }),
  signOutBrowserAccount: (courseId: string, id: string) =>
    request<{ account: null }>(`/courses/${encodeURIComponent(courseId)}/browser-accounts`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'sign-out', id }),
    }),
  listPasskeys: (courseId: string) =>
    request<{ passkeys: ClassroomPasskey[] }>(`/courses/${encodeURIComponent(courseId)}/passkeys`),
  passkeyRegisterOptions: (courseId: string) =>
    request<PasskeyRegisterOptions>(`/courses/${encodeURIComponent(courseId)}/passkeys/register/options`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }),
  passkeyRegisterVerify: (courseId: string, body: { challenge: string; label?: string; credential: unknown }) =>
    request<{ passkey: ClassroomPasskey }>(`/courses/${encodeURIComponent(courseId)}/passkeys/register/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
  revokePasskey: (courseId: string, passkeyId: string) =>
    request<{ revoked: boolean }>(`/courses/${encodeURIComponent(courseId)}/passkeys/${encodeURIComponent(passkeyId)}`, {
      method: 'DELETE',
    }),
  passkeyAuthenticateOptions: (courseId: string) =>
    request<PasskeyAuthenticateOptions>(`/courses/${encodeURIComponent(courseId)}/passkeys/authenticate/options`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }),
  passkeyAuthenticateVerify: (courseId: string, body: { challenge: string; credential: unknown; join?: boolean }) =>
    request<PasskeyAuthResult>(`/courses/${encodeURIComponent(courseId)}/passkeys/authenticate/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
  // Who the caller is, from their token. The book surface needs this before it
  // can open the student's own annotation room, and there is no assignment in
  // hand there to ask through.
  me: () => {
    const course = new URLSearchParams(window.location.search).get('course')
    return request<ClassroomIdentity>(`/me${course ? `?course=${encodeURIComponent(course)}` : ''}`)
  },
  openCourses: () => request<{ courses: { id: string; title: string }[] }>('/courses/open'),
  register: (courseId: string, body: { preferredName: string; pronouns?: string; universityLogin: string }) => request<RegisteredStudent>(`/courses/${encodeURIComponent(courseId)}/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
  createDeviceTransfer: (courseId: string, returnPath: string) => request<DeviceTransfer>(`/courses/${encodeURIComponent(courseId)}/device-transfer`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ returnPath }),
  }),
  createEditorCode: (courseId: string, challenge?: string) => request<{ transferCode: string; expiresAt: string }>(`/courses/${encodeURIComponent(courseId)}/device-transfer`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ editor: true, ...(challenge ? { challenge } : {}) }),
  }),
  redeemDeviceTransfer: (courseId: string, transferCode: string) => request<RegisteredStudent>(`/courses/${encodeURIComponent(courseId)}/device-transfer/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transferCode }),
  }),
  // A sign-in link an already-signed-in instructor opens on another device.
  // The caller's identity rides the existing request carriers (the HttpOnly
  // browser-session cookie after a first handoff); the response carries only
  // the opaque single-use handoff URL, never a token value.
  createInstructorHandoff: (courseId: string, assignmentId: string, location?: string) => request<InstructorHandoff>(`/courses/${encodeURIComponent(courseId)}/instructor-handoff`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assignment: assignmentId, ...(ACTIVE_CONFIG.publicationUrl ? { reader: ACTIVE_CONFIG.publicationUrl } : {}), ...(location ? { location } : {}) }),
  }),
  // A link the instructor sends to a student who cannot get back in on their own.
  // It resolves to that student's existing row, so it repairs rather than enrols.
  // `project` is where redeeming it lands them; the page supplies it because the
  // instructor's URL does not carry one and without it the app opens the picker.
  createRepairLink: (courseId: string, studentId: string, project?: string, assignmentId?: string) => request<RepairLink>(`/courses/${encodeURIComponent(courseId)}/students/${encodeURIComponent(studentId)}/repair-link`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project, assignmentId }),
  }),
  placeHandIn: (courseId: string, archiveFile: string, where: { assignmentId: string; studentId: string }) => request<Submission>(`/courses/${encodeURIComponent(courseId)}/hand-ins/${archiveFile}/place`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(where),
  }),
  classList: (courseId: string) => request<{ people: { name: string; email: string }[] }>(`/courses/${encodeURIComponent(courseId)}/class-list`),
  saveClassList: (courseId: string, text: string) => request<{ people: { name: string; email: string }[]; unread: string[] }>(`/courses/${encodeURIComponent(courseId)}/class-list`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
  }),
  addHomework: (courseId: string, homework: { id: string; title: string; dueAt: string }) => request<Assignment>(`/courses/${encodeURIComponent(courseId)}/assignments`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...homework, isNew: true }),
  }),
  setDueDate: (courseId: string, id: string, dueAt: string) => request<Assignment>(`/courses/${encodeURIComponent(courseId)}/assignments/${encodeURIComponent(id)}/due`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dueAt }),
  }),
  removeUnusedHomework: (courseId: string, id: string) => request<{ removed: boolean }>(`/courses/${encodeURIComponent(courseId)}/assignments/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  status: (courseId: string) => request<CourseStatus>(`/courses/${encodeURIComponent(courseId)}/status`),
  // The course's assignments, which both a student and an instructor may read.
  // It is the only place that says which documents of a course are homework, so
  // it is what the table of contents asks to mark them. A reader with no
  // classroom credential gets 401 and no marks.
  assignments: (courseId: string) => request<{ assignments: Assignment[] }>(`/courses/${encodeURIComponent(courseId)}/assignments`),
  problems: (assignmentId: string) => request<ProblemsView>(`/assignments/${encodeURIComponent(assignmentId)}/problems`),
  // The student's own work. Their identity comes from their token, so this
  // takes no student id and cannot be aimed at anyone else.
  mySubmission: (assignmentId: string) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/mine`),
  uploadMine: (assignmentId: string, archive: File) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/mine/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: archive,
  }),
  uploadForStudent: (assignmentId: string, studentId: string, archive: File) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: archive,
  }),
  assignment: (id: string) => request<Assignment>(`/assignments/${encodeURIComponent(id)}`),
  submission: (assignmentId: string, studentId: string) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}`),
  feedback: (assignmentId: string, studentId: string, body: { title: string; text: string; attached?: boolean }) => request<{ id: string }>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  grade: (assignmentId: string, studentId: string) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/grade`, { method: 'POST' }),
  /**
   * Return a marking sticky: the server copies it and its recording into the
   * student's own layer on the chapter, and marks the submission returned.
   * `sticky` is the shape record as it stands in the marker's layer.
   */
  returnSticky: (assignmentId: string, studentId: string, body: { problemId: string; bookRoomId: string; sticky: unknown }) => request<Submission & { returnedSticky: { roomId: string; shapeId: string; recordingId: string } }>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/return-sticky`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
  /**
   * Send a reply sticky back: the student whose answer the thread is about
   * sends it to the instructor, into that instructor's own layer.
   */
  replySticky: (assignmentId: string, studentId: string, body: { problemId: string; bookRoomId: string; instructorId: string; sticky: unknown }) => request<{ sentSticky: { roomId: string; shapeId: string; recordingId: string } }>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/reply-sticky`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
}

/**
 * Move or copy annotations between two layers, performed by the server
 * against the authoritative room stores (`POST /api/layers/transfer` — a
 * rooms endpoint, not a classroom one, so it is addressed at the API root).
 * The caller's identity rides the same carriers as every classroom request.
 * A refusal throws with the server's message and status; nothing local has
 * been created or deleted, so the selection simply stays where it was.
 */
/** What this caller may do in one sync room, as the room gate answers it. */
export type RoomCapability = 'write' | 'read' | 'deny'

/**
 * What this caller may do in each named room (`GET /api/rooms/capabilities`),
 * the lookup form of the decision that admits sync sockets and authorizes
 * transfers. Layer controls gate on it so what they offer is what the server
 * will accept. An empty ask answers empty without a request; a failure
 * throws with the server's message and status, like every request here.
 */
export async function fetchRoomCapabilities(rooms: string[]): Promise<Record<string, RoomCapability>> {
  const unique = [...new Set(rooms.filter(room => typeof room === 'string' && room.length > 0))]
  if (!unique.length) return {}
  const query = unique.map(encodeURIComponent).join(',')
  const result = await requestAt<{ capabilities: Record<string, RoomCapability> }>(
    `${DATABASE_HTTP}/api/rooms/capabilities?rooms=${query}`,
  )
  return result.capabilities ?? {}
}

export function transferLayerShapes(body: LayerTransferRequest): Promise<LayerTransferResult> {
  return requestAt<LayerTransferResult>(`${DATABASE_HTTP}/api/layers/transfer`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}
