import { Router, urlencoded } from 'express'
import { extractToken, resolveIdentity, requireRead } from '../lib/auth.mjs'
import { classroomReaderUrls, approvedReaderOrigins, requestOrigin, embeddedClassroomToken, installClassroomReaderSessionRoutes, sendClassroomReaderRefusal, validatedReaderReturn,
  cookieValue, EMBEDDED_CLASSROOM_COOKIE, FIRST_PARTY_CLASSROOM_COOKIE, installClassroomAccountRoutes, preserveClassroomCookies, setClassroomCookie } from '../lib/classroom-reader-session.mjs'
import { injectBridge } from '../lib/html-injector.mjs'
import { carryClassroomTokenInStylesheet, carryClassroomTokenOnRelativeImports, carryClassroomTokenOnRelativeLinks } from '../lib/classroom-token-links.mjs'
import { privatePageCapturePolicy, privatePageIdentityHeaders } from '../lib/private-page-policy.mjs'
import { join, extname } from 'node:path'
import { Zip, ZipPassThrough, strFromU8 } from 'fflate'
import { buildClassroomExport } from '../lib/classroom-export.mjs'
import { solutionsOpenAt } from '../lib/classroom-solution-opening.mjs'
import { solutionPageExists } from '../lib/classroom-missing-solution-alert.mjs'
import { TEXT_PAGE, readHandIn } from '../lib/classroom-submission.mjs'
import { isSupportedRenderDependency } from '../../cli/lib/html-artifact-files.mjs'
import { classroomPublicationLocation } from '../../shared/classroom-publication-route.mjs'
import { publishedSolutionForAssignment } from '../../shared/classroom-publication-page.mjs'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { studentOverlayRoomId } from '../../shared/classroom-rooms.mjs'
import { attachClassroomDraftApiRoutes, refuseOtherReader } from '../lib/classroom-notebook-route.mjs'
import { ALREADY_JOINED, installClassroomPasskeyRoutes, joinRefusal } from '../lib/classroom-passkey-routes.mjs'

/** A recording id that names a file in a recordings directory and nothing else. */
const RECORDING_ID = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Copy a sticky's recording into the room its copy is placed in, and every
 * sticky nested inside it.
 *
 * A recording is as visible as the room it is in (`requireRecordingAccess`),
 * so the copy is the recipient's because it is in their layer, and the original
 * stays wherever it was written. A reply holds the sticky it answers, and that
 * one may hold the one before: each plays from its own recording, so each is
 * copied into the same room and the copy's references are rewritten to the
 * copies. Otherwise the recipient would play the outer sticky and find the
 * conversation inside it locked in someone else's layer. Written beside the
 * originals, under the chapter the stickies were written on.
 */
function copyStickyRecording(doc, recordingId, room, projectDir, copies = new Map()) {
  if (copies.has(recordingId)) return copies.get(recordingId)
  const dir = join(projectDir(String(doc)), 'recordings')
  const source = join(dir, `${recordingId}.json`)
  const sourceAudio = join(dir, `${recordingId}.audio`)
  if (!existsSync(source)) throw new StickyCopyError(`No recording ${recordingId} is stored under ${doc}`)
  const meta = JSON.parse(readFileSync(source, 'utf8'))
  const inkOnly = meta.duration_ms === 0 && meta.audioMime === ''
  if (!inkOnly && !existsSync(sourceAudio)) throw new StickyCopyError(`Recording ${recordingId} under ${doc} has no audio yet; it may still be uploading`)
  const id = `${recordingId}-r${crypto.randomBytes(4).toString('hex')}`
  copies.set(recordingId, id)
  const nested = record => {
    if (record?.typeName !== 'shape' || record.type !== 'av-sticky' || record.props?.doc !== doc) return record
    const inner = String(record.props.recordingId || '')
    if (!RECORDING_ID.test(inner)) return record
    return { ...record, props: { ...record.props, recordingId: copyStickyRecording(doc, inner, room, projectDir, copies) } }
  }
  const nestedIn = snapshot => snapshot?.document?.store
    ? { ...snapshot, document: { ...snapshot.document, store: Object.fromEntries(Object.entries(snapshot.document.store).map(([key, record]) => [key, nested(record)])) } }
    : snapshot
  const events = (meta.events || []).map(event => event.kind === 'stroke' ? { ...event, put: event.put.map(nested) }
    : event.kind === 'base' ? { ...event, snapshot: nestedIn(event.snapshot) }
    : event)
  // A take that continues an earlier one plays the earlier one first, so the
  // earlier one travels too, copied under this room and renamed in the copy.
  const prelude = meta.prelude && RECORDING_ID.test(String(meta.prelude.recordingId || ''))
    ? { ...meta.prelude, recordingId: copyStickyRecording(doc, String(meta.prelude.recordingId), room, projectDir, copies) }
    : meta.prelude
  if (!inkOnly) copyFileSync(sourceAudio, join(dir, `${id}.audio`))
  // Metadata last, atomically: any required recorded audio is already present.
  const path = join(dir, `${id}.json`)
  writeFileSync(`${path}.tmp`, JSON.stringify({ ...meta, id, room, events, baseSnapshot: nestedIn(meta.baseSnapshot), ...(prelude ? { prelude } : {}) }))
  renameSync(`${path}.tmp`, path)
  return id
}

class StickyCopyError extends Error {}

// The layer-transfer route re-scopes a transferred sticky's recordings the
// same way Return and Send do, so the one copy mechanism is shared rather
// than reimplemented where its nested-recording rules would drift.
export { copyStickyRecording, StickyCopyError }

const require = createRequire(import.meta.url)
const QRCode = require('qrcode-terminal/vendor/QRCode')
const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel')
const DEVICE_TRANSFER_TTL_MS = 10 * 60 * 1000
// A repair link is read out of an email rather than off the screen of the device
// that made it, so it has to survive the gap between the instructor sending it and
// the student getting to it. Still single-use, and still a credential for one
// student, which is what bounds it — the expiry is not the thing keeping it safe.
const REPAIR_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** A time that is one moment everywhere, not a day that starts at a different time in every zone. */
const dueDateNeeds = dueAt => `The due date ${JSON.stringify(dueAt)} needs a time and a time zone, such as 2027-01-21T23:59:00-05:00.`
const isMoment = time => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(String(time)) && !Number.isNaN(Date.parse(time))

export function classroomTransferQrSvg(value) {
  const qr = new QRCode(-1, QRErrorCorrectLevel.M)
  qr.addData(value)
  qr.make()
  const quiet = 4
  const size = qr.getModuleCount() + quiet * 2
  const modules = []
  for (let row = 0; row < qr.getModuleCount(); row++) {
    for (let col = 0; col < qr.getModuleCount(); col++) {
      if (qr.isDark(row, col)) modules.push(`M${col + quiet} ${row + quiet}h1v1h-1z`)
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path fill="#000" d="${modules.join('')}"/></svg>`
}

/**
 * The URL a transfer code is redeemed at.
 *
 * `returnPath` and `project` are arguments rather than things read off the
 * request, because the two callers differ on both. A student adding a device is
 * making a link for themselves: their page is where they want to land, and it
 * already names the project. An instructor is making a link for somebody else:
 * the gradebook they are standing on is not the student's destination and names
 * no project. The transfer code is the credential in both cases — no token of
 * any kind is written into the URL, because a link that leaves the browser must
 * never carry a capability.
 *
 * `project` matters because without it the app never calls `loadDocument` and
 * shows the manifest picker instead — a repaired student would arrive at a list
 * of documents rather than in their class.
 */
function deviceTransferUrl(req, courseId, transferCode, { returnPath = '', project = null } = {}) {
  const protocol = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim()
  const origin = `${protocol}://${req.get('host')}`
  const requested = String(returnPath || '').startsWith('/') ? new URL(returnPath, origin) : null
  let url = requested?.origin === origin ? requested : new URL('/', origin)
  if (req.app.locals.classroomFrontendEntry) {
    const declared = classroomReaderUrls(req.app.locals.classroomReaderUrls)
    const matching = declared.filter(base => new URL(base).origin === req.headers.origin)
    // The first one set is where links lead when the request came from none of them.
    const readers = matching.length ? matching : declared
    if (!readers.length) throw new Error('This class server has no class website set to return to.')
    const target = new URL(req.app.locals.classroomFrontendEntry, readers[0])
    const input = new URL(String(returnPath || '/'), origin)
    for (const key of ['assignment', 'document', 'file', 'problem', 'location', 'privateProject']) {
      if (input.searchParams.has(key)) target.searchParams.set(key, input.searchParams.get(key))
    }
    target.hash = input.hash
    url = target
  }
  url.searchParams.delete('classroomToken')
  url.searchParams.delete('name')
  url.searchParams.delete('pwtab')
  url.searchParams.delete('pw')
  url.searchParams.set('workspace', 'classroom-transfer')
  url.searchParams.set('course', courseId)
  url.searchParams.set('transfer', transferCode)
  if (project) url.searchParams.set('project', project)
  return url.toString()
}

/**
 * The enrolment token a request carries.
 *
 * The classroom API sends it as a header. A document fetch cannot always: the
 * sync path already reads `classroomToken` off the URL because a browser
 * WebSocket cannot set headers, and the same token on the same page URL is what
 * lets a student reach their own submission through `/docs`. Same value, same
 * source, two carriers.
 */
function studentToken(req) {
  return req.headers['x-tlda-student-token'] || req.query?.classroomToken || cookieValue(req, FIRST_PARTY_CLASSROOM_COOKIE)
}

function rememberStudentToken(req, res, token) {
  setClassroomCookie(req, res, FIRST_PARTY_CLASSROOM_COOKIE, token)
}

function signInClassroomBrowser(req, res, store, token) {
  preserveClassroomCookies(req, res, store)
  rememberStudentToken(req, res, token)
  if (cookieValue(req, EMBEDDED_CLASSROOM_COOKIE)) {
    setClassroomCookie(req, res, EMBEDDED_CLASSROOM_COOKIE, null, { embedded: true })
  }
}

/**
 * Who this request is, from classroom identity tokens alone.
 *
 * A token carries identity and nothing else. A student token resolves against
 * the students table, an instructor token against the instructors table, and a
 * bearer token resolves against nothing — it is not consulted here at all. A
 * shared secret has no members, and "grouped to the instructors" presupposes a
 * group with members. Instructor membership is checked where it is used
 * (`store.isInstructorOf`), never here.
 */
export function classroomPrincipal(req, store) {
  const embedded = !req.headers?.['x-tlda-student-token'] && !req.query?.classroomToken ? embeddedClassroomToken(req) : null
  if (embedded && req.headers?.origin) {
    const instructor = store.instructorForBrowserSession?.(embedded)
    if (instructor) return { role: 'instructor', instructorId: instructor.id, courseId: instructor.courseId, displayName: instructor.displayName, preferredName: instructor.preferredName, pronouns: instructor.pronouns }
  }
  const token = studentToken(req)
  const student = store.studentForToken(token)
  if (student) return { role: 'student', studentId: student.id, courseId: student.courseId, displayName: student.displayName, preferredName: student.preferredName, pronouns: student.pronouns, layerScope: student.layerScope }
  const instructor = (store.instructorForToken ? store.instructorForToken(token) : null)
    || (embedded ? store.instructorForBrowserSession?.(embedded) : null)
  if (instructor) return { role: 'instructor', instructorId: instructor.id, courseId: instructor.courseId, displayName: instructor.displayName, preferredName: instructor.preferredName, pronouns: instructor.pronouns }
  return null
}

/**
 * Which carrier the classroom credential arrived on, for refusal logging.
 * Shape only — a refusal that will not say what it resolved is the defect
 * this exists for, and the token itself is never logged.
 */
export function classroomTokenCarrier(req) {
  if (req.headers?.['x-tlda-student-token']) return 'header'
  if (req.query?.classroomToken) return 'query'
  const cookie = String(req.headers?.cookie || '')
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith('tlda_classroom_token='))
  if (cookie) return 'cookie'
  return 'none'
}

/**
 * One line on a refusal: who was turned away from whose work, and what the
 * request resolved to. Role and carrier, never the token — the next
 * disagreement is settled by "a student over the header reached someone
 * else's submission" rather than by re-deriving which credential rode where.
 */
export function logClassroomRefusal(req, principal, docKey) {
  const who = principal?.role === 'student' ? `student:${principal.studentId}`
    : principal?.role === 'instructor' ? `instructor:${principal.instructorId}`
    : 'nobody'
  console.warn(`[classroom] refused "${docKey}" who=${who} carrier=${classroomTokenCarrier(req)} course=${principal?.courseId ?? 'none'}`)
}

/**
 * Give the browser the identity it has just proved, so the document's own
 * subresources can prove it too.
 *
 * A page authenticates with a header. The stylesheets and scripts it links do
 * NOT: the browser fetches those itself and attaches only cookies. So a reader
 * whose identity travels as a header is admitted to the document and refused
 * every asset it references -- measured on `df385a04e`'s successor as 403s on
 * `bootstrap.min.css`, `tippy.css` and `quarto-syntax-highlighting*.css`, which
 * is a chapter arriving unstyled and half-built rather than an error anyone
 * can read. A student never meets this, because their identity IS the cookie.
 *
 * Bounded deliberately. It runs only after the gate above has admitted the
 * caller, only when a principal actually resolved, and only when the identity
 * arrived by some carrier OTHER than the cookie. So it hands back the exact
 * credential the caller supplied and proved -- never one they did not have,
 * and never over the top of a cookie already in place.
 */
function rememberCarrierAsCookie(req, res, principal) {
  if (!principal) return
  const carried = req.headers['x-tlda-student-token'] || req.query?.classroomToken
  if (!carried) return
  if (String(req.headers?.cookie || '').includes('tlda_classroom_token=')) return
  rememberStudentToken(req, res, String(carried))
}

export function requireClassroomDocumentAccess(req, res, next) {
  const store = req.app?.locals?.classroomStore
  if (!store || !req.params?.name) return next()
  const resolvePrincipal = req.app?.locals?.resolveClassroomPrincipal || classroomPrincipal
  const principal = resolvePrincipal(req, store)
  const access = store.documentAccess(req.params.name, principal)
  if (!access.restricted || access.allowed) {
    rememberCarrierAsCookie(req, res, principal)
    return next()
  }
  logClassroomRefusal(req, principal, req.params.name)
  const error = access.submission
    ? 'A submitted assignment is readable by the student who handed it in and by an instructor'
    : 'This solution opens to students in the class once the homework is due'
  if (sendClassroomReaderRefusal(req, res, error)) return
  return res.status(403).json({ error })
}

/** Serve received output through the existing docs surface, with no project. */
export async function serveReceivedClassroomSubmission(req, res, next) {
  const store = req.app?.locals?.classroomStore
  const asset = req.docsAsset
  if (!store || !asset || !['GET', 'HEAD'].includes(req.method)) return next()
  const { name } = asset
  const filePath = asset.filePath || ''
  const owner = store.submissionDocumentOwner(name)
  if (!owner?.received || filePath.startsWith('history/')) return next()
  const principal = (req.app.locals.resolveClassroomPrincipal || classroomPrincipal)(req, store)
  if (!store.mayReadStudentWork(principal, owner)) {
    logClassroomRefusal(req, principal, name)
    return res.status(403).json({ error: 'This submitted work is private to its entitled classroom readers' })
  }
  rememberCarrierAsCookie(req, res, principal)
  res.set('Cache-Control', 'private, no-store')
  const artifact = store.submissionArtifact(name)
  if (!artifact) return res.status(404).json({ error: 'The received archive is missing' })
  // Same initial scrolling-page bounds as the HTML builder; the bridge reports
  // the rendered extent after load. This is view metadata, not a server build.
  const page = { file: artifact.pagePath, width: 1041, height: 1000, format: 'html', title: artifact.title || owner.assignmentId }
  if (filePath === 'page-info.json') return res.json([page])
  // Owners/instructors can follow relative downloads too. A common-layer
  // rendered-document grant does not open the student's authored source.
  if (!ownsStudent(principal, owner.studentId, store, owner.courseId)
    && !isSupportedRenderDependency(filePath) && !/\.pdf$/i.test(filePath)) {
    return res.status(404).json({ error: 'Not found' })
  }
  const match = /^received\/([a-f0-9-]{36})\/(.+)$/.exec(filePath)
  if (!match) return res.status(404).json({ error: 'Not found' })
  const submissionFiles = req.app.locals.classroomSubmissionFiles
  if (!submissionFiles) return res.status(500).json({ error: 'Classroom submission storage is not configured' })
  const entryPath = match[2]
  let entry
  try { entry = await submissionFiles.entry(name, `${match[1]}.zip`, entryPath) }
  catch (error) { return res.status(error.code === 'ENOENT' ? 404 : 500).json({ error: `The stored submission ZIP could not be read: ${error.message}` }) }
  if (!entry || entryPath.endsWith('/')) return res.status(404).json({ error: 'Not found' })
  if (/\.html?$/i.test(entryPath)) {
    const bytes = Buffer.from(entry)
    const parentOrigins = [...new Set([new URL(requestOrigin(req)).origin, ...approvedReaderOrigins(req)])]
    const capturePolicy = privatePageCapturePolicy({ store, principal, parentOrigins, documentKey: name,
      file: filePath, resolvedFile: filePath, bytes, pages: [{ ...page, file: filePath }] })
    res.set(privatePageIdentityHeaders(capturePolicy))
    // A received handout can still carry its standalone notebook loader.
    // Running it replaces the submitted answers with the viewer's local draft.
    const received = bytes.toString('utf8').replace(
      /<script\b[^>]*\ssrc\s*=\s*["'](?:[^"']*\/)?classroom-notebook\.js(?:[?#][^"']*)?["'][^>]*>\s*<\/script>/gi, '')
    const html = classroomTokenCarrier(req) === 'query'
      ? carryClassroomTokenOnRelativeLinks(received, String(req.query.classroomToken))
      : received
    return res.type('html').send(injectBridge(html, `/docs/${encodeURIComponent(name)}/`, '', { privatePageCapture: capturePolicy }))
  }
  if (/\.css$/i.test(entryPath) && classroomTokenCarrier(req) === 'query') {
    return res.type('css').send(carryClassroomTokenInStylesheet(strFromU8(entry), String(req.query.classroomToken)))
  }
  if (/\.m?js$/i.test(entryPath) && classroomTokenCarrier(req) === 'query') {
    return res.type(extname(entryPath)).send(carryClassroomTokenOnRelativeImports(strFromU8(entry), String(req.query.classroomToken)))
  }
  return res.type(extname(entryPath) || 'application/octet-stream').send(Buffer.from(entry))
}

// Rendered classroom work and its page metadata are read as the entitled
// person. Source, history and mutation routes retain their operator boundary.
// Callers still run requireClassroomDocumentAccess after this admission gate.
export function requireClassroomDocumentReader(req, res, next, name = req.params?.name, { solutionPages = [], metadata = false } = {}) {
  const store = req.app?.locals?.classroomStore
  const resolvePrincipal = req.app?.locals?.resolveClassroomPrincipal || classroomPrincipal
  const principal = store && resolvePrincipal(req, store)
  const access = store && name && store.documentAccess(name, principal)
  if (principal && access?.restricted && access.allowed) return next()
  // Only callers serving current rendered work opt in. A source project or
  // unrelated project is not a solution destination just because it is open.
  if ((req.method === 'GET' || req.method === 'HEAD') && principal && access && !access.restricted
    && Array.isArray(solutionPages) && solutionPages.length) {
    // The assignment's handout is current rendered class material too. This
    // admission is used only by rendered-output and page-metadata callers;
    // source, history and mutations still pass through their operator gate.
    const isHandout = store.listAssignments(principal.courseId)
      .some(assignment => assignment.handoutDocKey === name)
    if (isHandout && solutionPages.every(page => typeof page === 'string' && page.endsWith('.html'))) return next()
    const assignments = store.listAssignments(principal.courseId)
      .filter(assignment => assignment.solutionsDocKey === name && store.maySeeSolutionsFor(assignment, principal))
    // A course book's index also contains chapters. Its own instructor needs
    // that current index to locate an assignment; this grants no page body,
    // source, history or mutation access. Those callers keep their own gates.
    if (metadata && assignments.length && store.isInstructorOf(principal, principal.courseId)
      && solutionPages.every(page => typeof page === 'string' && page.endsWith('.html'))) return next()
    if (solutionPages.every(page => typeof page === 'string' && assignments.some(assignment =>
      assignment.bookPageFile?.replace(/^_book\//, '') === page.replace(/^(?:app|_book)\//, '')))) return next()
  }
  return requireRead(req, res, next)
}

function ownsStudent(principal, studentId, store, courseId = null) {
  if (principal?.role === 'student' && principal.studentId === studentId) return true
  // An instructor of the student's course may act on their row: grading,
  // feedback, rerender, repair. Membership, not the role string alone — the
  // course id comes from the assignment or the path, never from the caller.
  if (principal?.role === 'instructor' && store && courseId) return store.isInstructorOf(principal, courseId)
  return false
}

// The rule itself is `store.mayReadStudentWork`, because the document, the
// index, the history and the sync room ask the same question. The stored
// student's course supplies authority even when no assignment was registered.
function canReadStudent(principal, assignmentId, studentId, store) {
  const student = store.getStudent(studentId)
  if (!student || !store.getSubmission(assignmentId, studentId)) return false
  return store.mayReadStudentWork(principal, { studentId, courseId: student.courseId })
}

// Documents are fetched by key, so handing a student solutionsDocKey before the
// solution opens hands them the solution: the difference between a rule and a
// suggestion is whether the key is in the response at all.
function forStudent(assignment, principal, store, projectDir = null, missingSolutionNotifier = null) {
  const ready = solutionPageExists(assignment, projectDir)
  if (store.maySeeSolutionsFor(assignment, principal)) {
    if (!ready) void missingSolutionNotifier?.checkAssignment(assignment)
    return { ...assignment, solutionsReady: ready }
  }
  const { solutionsDocKey, solutionsVersion, ...withheld } = assignment
  const opens = solutionsOpenAt(assignment)
  return { ...withheld, solutionsLocked: Boolean(solutionsDocKey?.trim()), solutionsOpenAt: opens === null ? null : new Date(opens).toISOString(), solutionsReady: false }
}

export function createClassroomRouter({ store, submissionFiles, projectDir, sourceDir, readProject, ensureSolutionMetadata = null, placeSolutionArchive = null, missingSolutionNotifier = null, resolvePrincipal = classroomPrincipal, roomAccess = null, resolveRegistrationAccess = null, resolveManifestAccess = null, resolveLinkAccessToken = null, resolveTemplateVersion, readIssuedTemplate, deriveHandout, putRoomRecords = null, readRoomRecords = null, listFeedbackRooms = null, readerUrls = [], resolveSubmissionBuild, rerunFailedBuild, draftManager = null } = {}) {
  if (!store || !submissionFiles || typeof projectDir !== 'function' || typeof sourceDir !== 'function') {
    throw new Error('Classroom API requires its store, submission storage and explicit file roots')
  }
  const forInstructor = assignment => {
    const solutionsReady = solutionPageExists(assignment, projectDir)
    if (!solutionsReady) void missingSolutionNotifier?.checkAssignment(assignment)
    return { ...assignment, solutionsReady }
  }
  const router = Router()
  router.use((req, res, next) => {
    // Confirmation uses a normal top-level form, not a script-driven bounce.
    if (req.path.endsWith('/instructor-handoff/confirm') && req.method === 'POST') return urlencoded({ extended: false, limit: '8kb' })(req, res, next)
    return next()
  })
  installClassroomReaderSessionRoutes(router, { store, bases: readerUrls })
  installClassroomAccountRoutes(router, { store })
  installClassroomPasskeyRoutes(router, {
    store,
    resolvePrincipal,
    signInClassroomBrowser,
  })
  // Self-enrolment is the product: a student with no credential yet arrives and
  // leaves holding a per-person token. Gating this on a bearer would make the
  // class link the credential, which is exactly the model being removed. The
  // `resolveRegistrationAccess` parameter stays accepted and ignored so older
  // callers keep constructing.
  router.get('/courses/open', (_req, res) => res.json({ courses: store.openCourses() }))
  router.post('/courses/:courseId/register', (req, res) => {
    const preferredName = String(req.body?.preferredName || '').trim()
    const pronouns = String(req.body?.pronouns || '').trim()
    const universityLogin = String(req.body?.universityLogin || '').trim().toLowerCase()
    if (!preferredName || !universityLogin) return res.status(400).json({ error: 'preferredName and universityLogin are required' })
    if (!/^[a-z0-9._+-]+(@[a-z0-9.-]+)?$/.test(universityLogin)) return res.status(400).json({ error: 'That email has a character this page can’t use. Check it and try again.' })
    const refused = joinRefusal(store, req.params.courseId)
    if (refused) return res.status(refused.status).json({ error: refused.error })
    const enrollmentToken = crypto.randomBytes(32).toString('hex')
    // Made up by the instructor to try a homework with; see `tlda classroom try`.
    const madeUp = req.body?.madeUp === true && store.isInstructorOf(resolvePrincipal(req, store), req.params.courseId)
    try {
      const student = store.registerStudent({ madeUp, courseId: req.params.courseId, preferredName, pronouns, universityLogin, enrollmentToken })
      signInClassroomBrowser(req, res, store, enrollmentToken)
      return res.status(201).json({ student, enrollmentToken })
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: ALREADY_JOINED })
      throw error
    }
  })
  // Redeeming is proving possession of the transfer code, which is itself a
  // per-student secret minted against their own row. No bearer is consulted.
  // FIRST-INSTRUCTOR BOOTSTRAP, INSIDE THE ONE BEARER EXCEPTION. The setup
  // CLI mints the first instructor for a course and there is nothing else to
  // authorise it with — no instructor identity exists yet to check membership
  // against. So a bearer caller creating a course with zero instructors mints
  // exactly one instructor row from the setup-supplied identity fields and
  // returns its per-person token once. A bearer caller against a course that
  // already has an instructor mints nothing: re-running setup re-records the
  // course and returns it without a token, so a lost first token is a named
  // one-time recovery, never a silent re-mint. An instructor-identity caller
  // creating a second course gets course-only — their identity already
  // resolves, so there is nothing to bootstrap. This stays inside course
  // creation; the instructors route below still requires a resolving
  // instructor of that course for every later mint.
  //
  // Defined ahead of the principal gate below ON PURPOSE: a bootstrap caller
  // holds only a bearer and no per-person token, so the gate would 401 them
  // before they arrived. The handler takes either an instructor identity (a
  // second course from an existing instructor) or any valid token. Tokens
  // carry no level — the bearer only admits, it grants nothing by itself.
  router.post('/courses', (req, res) => {
    const principal = resolvePrincipal(req, store)
    if (principal) req.classroomPrincipal = principal
    const authorised = principal?.role === 'instructor'
      || !!resolveIdentity(extractToken(req))
    if (!authorised) return res.status(401).json({ error: 'Unauthorized' })
    const { id, title, preferredName, pronouns, instructorDisplayName, instructorUniversityLogin } = req.body || {}
    if (!id || !title || !String(preferredName || '').trim()) return res.status(400).json({ error: 'id, title, and preferredName are required' })
    // A resolving instructor needs no bootstrap: their identity already
    // exists, and minting beside it would attach a second row to a call that
    // asked for a course.
    if (principal) return res.status(201).json(store.upsertCourse({ id, title, preferredName: String(preferredName).trim(), pronouns }))
    // Bootstrap identity is validated BEFORE the course row is touched: a
    // bearer caller that cannot name the first instructor must not create or
    // alter the course on the way to being refused. The refusal below asserts
    // both halves — no row, no mint.
    if (store.getCourse(id) && store.listInstructors(id).length > 0) {
      return res.status(201).json(store.upsertCourse({ id, title, preferredName: String(preferredName).trim(), pronouns }))
    }
    const login = String(instructorUniversityLogin || '').trim().toLowerCase()
    const displayName = String(instructorDisplayName || '').trim()
    if (!displayName || !login) return res.status(400).json({ error: 'instructorDisplayName and instructorUniversityLogin are required to bootstrap the first instructor' })
    if (!/^[a-z0-9._-]+$/.test(login)) return res.status(400).json({ error: 'instructorUniversityLogin contains unsupported characters' })
    const course = store.upsertCourse({ id, title, preferredName: String(preferredName).trim(), pronouns })
    const token = crypto.randomBytes(32).toString('hex')
    try {
      const instructor = store.registerInstructor({ courseId: id, displayName, preferredName: String(preferredName).trim(), pronouns, universityLogin: login, token })
      rememberStudentToken(req, res, token)
      return res.status(201).json({ ...course, instructor, token })
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'That university login is already an instructor for this course' })
      throw error
    }
  })
  router.post('/courses/:courseId/device-transfer/redeem', (req, res) => {
    const transferCode = String(req.body?.transferCode || '')
    if (!transferCode) return res.status(400).json({ error: 'transferCode is required' })
    const enrollmentToken = crypto.randomBytes(32).toString('hex')
    const result = store.redeemDeviceTransfer({ courseId: req.params.courseId, transferCode, enrollmentToken })
    if (result.status === 'invalid') return res.status(404).json({ error: 'Transfer link is invalid for this class' })
    if (result.status === 'expired') return res.status(410).json({ error: 'Transfer link has expired' })
    if (result.status === 'used') return res.status(409).json({ error: 'Transfer link has already been used' })
    signInClassroomBrowser(req, res, store, enrollmentToken)
    return res.json({ student: result.student, enrollmentToken })
  })
  // An editor signs in through the browser the student already uses. It opens
  // this address with a challenge it holds the answer to; the class page asks
  // the student, and hands the editor a one-use code. No link carries a sign-in.
  router.get('/connect', (req, res) => {
    const { challenge, state, scheme, assignment } = req.query
    const reader = req.app.locals.classroomReaderUrls?.[0]
    if (!reader) return res.status(409).type('text/plain').send('This class server has no class website set, so an editor cannot be connected.')
    if (![challenge, state].every(value => /^[A-Za-z0-9_-]{43}$/.test(String(value))) || !/^[a-z][a-z0-9-]{1,30}$/.test(String(scheme))) {
      return res.status(400).type('text/plain').send('This address is not complete. Go back to your editor and try again.')
    }
    const target = new URL('app.html', reader)
    const courseId = store.getAssignment(String(assignment || ''))?.courseId
    if (courseId) target.searchParams.set('course', courseId)
    for (const [key, value] of Object.entries({ workspace: 'classroom-connect', challenge, state, scheme })) target.searchParams.set(key, value)
    res.redirect(302, target.href)
  })
  router.post('/connect/redeem', (req, res) => {
    const enrollmentToken = crypto.randomBytes(32).toString('hex')
    const result = store.redeemDeviceTransfer({ transferCode: String(req.body?.transferCode || ''), verifier: req.body?.verifier, enrollmentToken })
    if (result.status !== 'redeemed') return res.status(410).json({ error: 'This code has run out or was already used. Try again to get a new one.' })
    res.set('Cache-Control', 'private, no-store')
    return res.json({ student: result.student, course: { id: result.student.courseId, title: store.getCourse(result.student.courseId).title }, enrollmentToken })
  })
  // Redeeming the instructor's handoff is the browser's first login, so it
  // sits ahead of the principal gate with the device-transfer redeem: there is
  // no classroom identity yet to admit, and the gate would 401 the very call
  // that creates one.
  router.post('/courses/:courseId/instructor-handoff/redeem', (req, res) => {
    const transferCode = String(req.body?.transferCode || '')
    if (!transferCode) return res.status(400).json({ error: 'transferCode is required' })
    // The browser's own credential, minted here and never stored raw: the
    // store keeps only its hash, and the value below leaves solely as the
    // HttpOnly cookie. The instructor's long-lived token is untouched.
    const sessionToken = crypto.randomBytes(32).toString('hex')
    let result
    try {
      result = store.redeemInstructorBrowserHandoff({ courseId: req.params.courseId, transferCode, sessionToken })
    } catch (error) {
      // The transaction rolled back whole: the handoff stays redeemable and
      // no session row exists, so answer 500 with NO cookie rather than
      // admitting a browser the store never recorded.
      console.error(`[classroom] instructor handoff redeem failed for course "${req.params.courseId}": ${error?.message || error}`)
      return res.status(500).json({ error: 'Handoff redemption failed; the link remains usable' })
    }
    if (result.status === 'invalid') return res.status(404).json({ error: 'Handoff link is invalid for this class' })
    if (result.status === 'expired') return res.status(410).json({ error: 'Handoff link has expired' })
    if (result.status === 'used') return res.status(409).json({ error: 'Handoff link has already been used' })
    signInClassroomBrowser(req, res, store, sessionToken)
    return res.json({ instructor: { id: result.instructor.id, courseId: result.instructor.courseId, displayName: result.instructor.displayName } })
  })
  // A bearer that is PRESENT and resolves. `resolveIdentity` alone answers
  // operator for every caller when gating is off; requiring the token to be
  // carried keeps the two shell routes below off the path a classroom browser
  // takes, which never sends a bearer.
  const presentedBearer = req => {
    const token = extractToken(req)
    return !!token && !!resolveIdentity(token)
  }
  // Named recovery for the instructor who has lost both the per-person token
  // and every browser session: `tlda classroom login`. Admitted by the bearer,
  // the way the bootstrap in `POST /courses` is -- the one other place the
  // bearer authorises anything classroom. It rotates the instructor's token
  // (the old one stops resolving; browser sessions are separate rows and
  // survive) and mints a handoff with the new one, so the response carries
  // the opaque handoff URL. An explicit CLI export can also request the new
  // credential in the response body for private file storage. Ahead of the principal
  // gate ON PURPOSE: the caller holds no classroom identity, which is the
  // condition this exists for.
  router.post('/courses/:courseId/instructor-recovery', (req, res) => {
    if (!presentedBearer(req)) return res.status(401).json({ error: 'Unauthorized' })
    const courseId = req.params.courseId
    if (!store.getCourse(courseId)) return res.status(404).json({ error: 'Course not found' })
    const instructors = store.listInstructors(courseId)
    const login = String(req.body?.universityLogin || '').trim().toLowerCase()
    const row = login
      ? instructors.find(instructor => instructor.id === `${courseId}:${login}`) || null
      : instructors.length === 1 ? instructors[0] : null
    if (!row) {
      return res.status(login ? 404 : 400).json({
        error: login
          ? `No active instructor "${login}" in course "${courseId}"`
          : `Course "${courseId}" has ${instructors.length} active instructors; name one with universityLogin`,
        instructors: instructors.map(instructor => instructor.id.slice(courseId.length + 1)),
      })
    }
    const token = crypto.randomBytes(32).toString('hex')
    const createdAt = new Date().toISOString()
    const expiresAt = new Date(Date.parse(createdAt) + INSTRUCTOR_HANDOFF_TTL_MS).toISOString()
    const transferCode = crypto.randomBytes(32).toString('base64url')
    let handoffUrl
    try { handoffUrl = instructorHandoffUrl(req, courseId, transferCode, instructorMarkingAssignment(courseId, req.body?.assignment)) }
    catch (error) { return res.status(error.status || 400).json({ error: error.message }) }
    const recover = () => {
      store.rotateInstructorToken({ instructorId: row.id, token })
      store.createInstructorBrowserHandoff({ instructorId: row.id, courseId, transferCode, instructorToken: token, createdAt, expiresAt })
    }
    const exportInstructorToken = req.body?.exportInstructorToken === true
    if (exportInstructorToken) {
      // An export that cannot mint its handoff must not lose the old token.
      try { store.db.transaction(recover)() }
      catch { return res.status(500).json({ error: 'Instructor credential export failed; no token was changed' }) }
      res.setHeader('Cache-Control', 'no-store')
    } else recover()
    res.status(201).json({ handoffUrl, expiresAt, instructor: row, ...(exportInstructorToken ? { instructorToken: token } : {}) })
  })
  // The repair link minted from a shell (`tlda classroom repair`) over the
  // bearer, rather than from an instructor's browser. A caller without a
  // presented bearer falls through to the instructor-gated route below.
  router.post('/courses/:courseId/students/:studentId/repair-link', (req, res, next) => {
    if (!presentedBearer(req)) return next()
    return mintRepairLink(req, res)
  })
  // End a finished class's student sign-ins (`tlda classroom end`). Operators
  // only, and not an instructor's button: every student is signed out at once.
  router.post('/courses/:courseId/end-student-sign-ins', (req, res) => {
    if (!presentedBearer(req)) return res.status(401).json({ error: 'Unauthorized' })
    if (!store.getCourse(req.params.courseId)) return res.status(404).json({ error: 'Course not found' })
    res.json(store.endStudentSignIns(req.params.courseId))
  })
  // The course's assignments, read from a shell over the bearer
  // (`tlda classroom assignments`). A caller without a presented bearer
  // falls through to the principal-gated route below.
  router.get('/courses/:courseId/assignments', (req, res, next) => {
    if (!presentedBearer(req)) return next()
    if (!store.getCourse(req.params.courseId)) return res.status(404).json({ error: 'Course not found' })
    res.json({ assignments: store.listAssignments(req.params.courseId).map(forInstructor) })
  })
  // Attach an already-built solutions project or place a rendered solution ZIP
  // into the server's private solutions folder (`tlda classroom attach`).
  // The page defaults to the project's or archive's only HTML page; several
  // pages require naming one, and the refusal lists them. Everything else on
  // the assignment row is kept as it is.
  const MAX_SOLUTION_ARCHIVE_BYTES = 50 * 1024 * 1024
  if (readProject || placeSolutionArchive) router.post('/courses/:courseId/assignments/:assignmentId/solutions', async (req, res) => {
    const bearer = presentedBearer(req)
    const principal = bearer ? null : resolvePrincipal(req, store)
    if (!bearer && !principal) return res.status(401).json({ error: 'Unauthorized' })
    if (!bearer && !store.isInstructorOf(principal, req.params.courseId)) {
      return res.status(403).json({ error: 'Instructor access required' })
    }
    const { courseId, assignmentId } = req.params
    const row = store.getAssignment(assignmentId)
    if (!row || row.courseId !== courseId) return res.status(404).json({ error: `Assignment "${assignmentId}" is not in course "${courseId}"` })
    const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
    if (contentType === 'application/zip' || contentType === 'application/octet-stream') {
      if (typeof placeSolutionArchive !== 'function') {
        return res.status(501).json({ error: 'This server does not accept direct solution archive uploads; pass a JSON solutionsDocKey instead' })
      }
      const chunks = []
      let total = 0
      let failed = false
      const archive = await new Promise((resolve, reject) => {
        req.on('aborted', () => { failed = true; reject(Object.assign(new Error('Solution upload stopped before it finished'), { status: 400 })) })
        req.on('error', error => { failed = true; reject(Object.assign(new Error(`Solution upload failed: ${error.message}`), { status: 400 })) })
        req.on('data', chunk => {
          if (failed) return
          total += chunk.length
          if (total > MAX_SOLUTION_ARCHIVE_BYTES) {
            failed = true
            reject(Object.assign(new Error('Solution archive exceeds the 50 MB limit'), { status: 413 }))
            return
          }
          chunks.push(chunk)
        })
        req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)) })
      }).catch(error => {
        res.status(error.status || 400).json({ error: error.message })
        return null
      })
      if (!archive) return
      if (!archive.length) return res.status(422).json({ error: 'Solution upload was empty' })
      const requestedKey = String(req.query?.solutionsDocKey || '').trim()
      const solutionsDocKey = requestedKey || `solutions-${row.id}`
      const pageFile = String(req.query?.page || req.query?.bookPageFile || '').trim() || null
      try {
        const placed = await placeSolutionArchive(solutionsDocKey, archive, { title: row.title, pageFile })
        const solutionsVersion = req.query?.solutionsVersion ? String(req.query.solutionsVersion) : row.solutionsVersion
        const updated = store.upsertAssignment({ ...row, solutionsDocKey: placed.solutionsDocKey, solutionsVersion, bookPageFile: placed.bookPageFile })
        return res.json({ ...updated, solutionsReady: solutionPageExists(updated, projectDir) })
      } catch (error) {
        return res.status(error.status || 400).json({ error: error.message, ...(error.pages ? { pages: error.pages } : {}) })
      }
    }
    if (typeof readProject !== 'function') {
      return res.status(400).json({ error: 'Upload a rendered solution ZIP with Content-Type: application/zip' })
    }
    const solutionsDocKey = String(req.body?.solutionsDocKey || '').trim()
    if (!solutionsDocKey) return res.status(400).json({ error: 'solutionsDocKey is required' })
    const project = await readProject(solutionsDocKey)
    if (!project) return res.status(404).json({ error: `Project "${solutionsDocKey}" does not exist` })
    const pages = Array.isArray(project.pageFiles) ? project.pageFiles : []
    let bookPageFile = String(req.body?.bookPageFile || '').trim()
    if (!bookPageFile) {
      if (pages.length !== 1) {
        return res.status(400).json({
          error: pages.length ? `Project "${solutionsDocKey}" has ${pages.length} pages; name one with bookPageFile` : `Project "${solutionsDocKey}" has no built page yet`,
          pages,
        })
      }
      bookPageFile = pages[0]
    } else if (bookPageFile.startsWith('/') || bookPageFile.split('/').includes('..') || !bookPageFile.endsWith('.html')) {
      return res.status(400).json({ error: 'bookPageFile must be a relative HTML path' })
    } else if (pages.length && !pages.includes(bookPageFile.replace(/^_book\//, ''))) {
      return res.status(400).json({ error: `"${bookPageFile}" is not a page of project "${solutionsDocKey}"`, pages })
    }
    if (typeof ensureSolutionMetadata === 'function') ensureSolutionMetadata(solutionsDocKey, bookPageFile, row.title)
    const solutionsVersion = req.body?.solutionsVersion ? String(req.body.solutionsVersion) : row.solutionsVersion
    const updated = store.upsertAssignment({ ...row, solutionsDocKey, solutionsVersion, bookPageFile })
    res.json({ ...updated, solutionsReady: solutionPageExists(updated, projectDir) })
  })
  // Asked by the homework's posted page, which anybody can read.
  router.get('/assignments/:assignmentId/place', (req, res) => {
    res.set('Cache-Control', 'no-store').sendStatus(store.getAssignment(req.params.assignmentId) ? 204 : 404)
  })

  router.use((req, res, next) => {
    const principal = resolvePrincipal(req, store)
    if (!principal) return res.status(401).json({ error: 'Unauthorized' })
    req.classroomPrincipal = principal
    next()
  })

  router.get('/documents/:documentKey/class-room', (req, res) => {
    const documentKey = req.params.documentKey
    if (!documentKey || /[/\\\0]/.test(documentKey) || documentKey === '.' || documentKey === '..'
      || documentKey.includes('::')) return res.status(400).json({ error: 'Invalid document key' })
    res.set('Cache-Control', 'private, no-store')
    const roomId = `doc-${documentKey}`
    const decision = roomAccess?.(req, roomId)
    if (!decision || !['read', 'write'].includes(decision.access)) return res.status(403).json({ error: decision?.reason || 'No Class room is authorized for this document' })
    return res.json({ roomId, access: decision.access })
  })

  // Membership, not a role string: the principal carries an instructor id, and
  // the store answers whether that id is a member of THIS course's instructors
  // group. A bearer level is never consulted — a shared secret has no members.
  // Course-scoped so one course's instructor is not every course's.
  const instructorOf = courseIdOf => (req, res, next) => {
    const courseId = typeof courseIdOf === 'function' ? courseIdOf(req) : courseIdOf
    return store.isInstructorOf(req.classroomPrincipal, courseId)
      ? next()
      : res.status(403).json({ error: 'Instructor access required' })
  }
  const instructor = instructorOf(req => req.params.courseId ?? req.body?.courseId)

  // The instructor's own first login, in the shape the setup CLI drives.
  //
  // The browser holds no classroom identity yet, so the mint is proved by the
  // minted instructor token itself — carried as the classroom header, in memory,
  // for this one call — and not by the principal gate, which would 401 the very
  // caller this exists for. The response carries only the opaque handoff URL:
  // the code in it is single-use and short-lived, and redeeming it sets the
  // HttpOnly classroom cookie without ever returning any token value. The cookie
  // value is a separate browser-session credential — its hash bound to the
  // instructor row in instructor_browser_sessions — so the CLI-held mint keeps
  // resolving through the same-run gated calls and after, each browser holds its
  // own session, and no persisted token material ever lands in the handoff rows.
  // AN HOUR, BECAUSE THE LINK HAS TO TRAVEL TO ANOTHER DEVICE. Ten minutes
  // assumed the instructor was at the keyboard where it was minted. Someone who
  // marks on an iPad reads the link on one machine and opens it on another, and
  // ten minutes made that a race they kept losing. Still single-use, still bound
  // to one browser session, still never returns a token value; only the window
  // to spend it is longer.
  const INSTRUCTOR_HANDOFF_TTL_MS = 60 * 60 * 1000
  function instructorMarkingAssignment(courseId, requested) {
    const id = String(requested || '').trim()
    let assignment
    if (id) {
      assignment = store.getAssignment(id)
      if (!assignment || assignment.courseId !== courseId) throw new Error('assignment is not in this course')
    } else {
      const assignments = store.listAssignments(courseId)
      const markable = assignments.filter(row => row.solutionsDocKey && row.bookPageFile)
      // Nothing to mark on yet, as on a class's first day: the class itself.
      if (!markable.length) return null
      if (markable.length !== 1) {
        const shellArg = value => /^[\w.:-]+$/.test(value) ? value : `'${String(value).replace(/'/g, "'\\''")}'`
        const detail = markable.length
          ? markable.map(row => `tlda classroom login --course ${shellArg(courseId)} --assignment ${shellArg(row.id)}`).join('\n')
          : assignments.map(row => `${row.id}: missing ${['solutionsDocKey', 'bookPageFile'].filter(field => !row[field]).join(', ')}`).join('\n') || 'No assignments are recorded.'
        throw new Error(`Course "${courseId}" has ${markable.length} assignments with a solution book destination. ${markable.length ? 'Name the assignment:' : 'No marking destination is available:'}\n${detail}`)
      }
      assignment = markable[0]
    }
    const missing = ['solutionsDocKey', 'bookPageFile'].filter(field => !assignment[field])
    if (missing.length) throw Object.assign(new Error(
      `Assignment "${assignment.id}" in course "${courseId}" has no solution book destination: missing ${missing.join(', ')}`,
    ), { status: 409 })
    return assignment
  }
  function instructorHandoffUrl(req, courseId, transferCode, assignment) {
    const protocol = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim()
    const origin = `${protocol}://${req.get('host')}`
    const readerBases = req.app?.locals?.classroomReaderUrls || []
    if (readerBases.length) {
      const reader = req.body?.reader || readerBases[0]
      if (!reader || !readerBases.includes(reader)) throw new Error('Choose one explicitly configured classroom reader base')
      const target = new URL('app.html', reader)
      target.searchParams.set('course', courseId)
      target.searchParams.set('classroomLogin', 'instructor')
      if (assignment) {
        // The issuer reads the finished reader metadata. This is navigation
        // within that reader, never a source of identity or assignment access.
        const location = req.body?.location
        if (location !== undefined) {
          if (typeof location !== 'string' || !location || /[:?#\\\0]/.test(location)
            || location.split('/').some(part => !part || part === '.' || part === '..')) {
            throw new Error('The published solution location must be a relative file path')
          }
          target.searchParams.set('location', location)
          target.searchParams.set('marking', '1')
        } else target.searchParams.set('location', classroomPublicationLocation(assignment.bookPageFile))
      }
      const url = new URL(`/api/classroom/courses/${encodeURIComponent(courseId)}/instructor-handoff/confirm`, origin)
      url.searchParams.set('returnTo', validatedReaderReturn(target.href, readerBases))
      url.searchParams.set('code', transferCode)
      return url.href
    }
    const url = new URL('/', origin)
    url.searchParams.delete('classroomToken')
    url.searchParams.delete('name')
    url.searchParams.delete('pwtab')
    url.searchParams.delete('pw')
    if (assignment) {
      const publicationBase = req.app?.locals?.classroomPublicationBase
      const publicationDir = req.app?.locals?.classroomPublicationDir
      // Use the publication's existing solution association, just as its
      // reader does. A mounted book alone does not contain every assignment.
      const publishedSolution = publicationBase && publicationDir
        ? publishedSolutionForAssignment(JSON.parse(readFileSync(join(publicationDir, 'page-info.json'), 'utf8')), assignment)
        : null
      if (publishedSolution) {
        url.pathname = `${publicationBase}app.html`
        url.searchParams.set('location', publishedSolution.file)
      } else {
        const page = assignment.bookPageFile.replace(/^_book\//, '')
        url.pathname = ['docs', assignment.solutionsDocKey, 'app', ...page.split('/').filter(Boolean)]
          .map(encodeURIComponent).join('/')
      }
    }
    url.searchParams.set('course', courseId)
    url.searchParams.set('handoff', transferCode)
    return url.toString()
  }
  router.post('/courses/:courseId/instructor-handoff', (req, res) => {
    const embeddedToken = embeddedClassroomToken(req)
    const principal = resolvePrincipal(req, store)
    const instructorToken = embeddedToken && store.instructorForBrowserSession?.(embeddedToken)?.id === principal?.instructorId
      ? embeddedToken : studentToken(req)
    const instructor = principal?.role === 'instructor' ? store.getInstructor(principal.instructorId) : null
    if (!instructor || instructor.courseId !== req.params.courseId) return res.status(401).json({ error: 'Unauthorized' })
    const createdAt = new Date().toISOString()
    const expiresAt = new Date(Date.parse(createdAt) + INSTRUCTOR_HANDOFF_TTL_MS).toISOString()
    const transferCode = crypto.randomBytes(32).toString('base64url')
    let handoffUrl
    try { handoffUrl = instructorHandoffUrl(req, req.params.courseId, transferCode, instructorMarkingAssignment(req.params.courseId, req.body?.assignment)) }
    catch (error) { return res.status(error.status || 400).json({ error: error.message }) }
    store.createInstructorBrowserHandoff({
      instructorId: instructor.id,
      courseId: req.params.courseId,
      transferCode,
      instructorToken,
      createdAt,
      expiresAt,
    })
    // The handoff code IS the credential in this URL, and it is single-use
    // with a ten-minute expiry — the raw instructor token never appears here.
    res.status(201).json({ handoffUrl, expiresAt })
  })
  router.post('/courses/:courseId/device-transfer', (req, res) => {
    const principal = req.classroomPrincipal
    if (principal.role !== 'student') return res.status(403).json({ error: 'Student access required' })
    if (principal.courseId !== req.params.courseId) return res.status(403).json({ error: 'Forbidden' })
    const createdAt = new Date().toISOString()
    const expiresAt = new Date(Date.parse(createdAt) + DEVICE_TRANSFER_TTL_MS).toISOString()
    const transferCode = crypto.randomBytes(32).toString('base64url')
    if (req.body?.editor === true) {
      const challenge = req.body.challenge ?? null
      if (challenge !== null && !/^[A-Za-z0-9_-]{43}$/.test(String(challenge))) return res.status(400).json({ error: 'This connection is not complete. Go back to your editor and try again.' })
      store.createDeviceTransfer({ studentId: principal.studentId, courseId: principal.courseId, transferCode, challenge, createdAt, expiresAt })
      return res.status(201).json({ transferCode, expiresAt })
    }
    let transferUrl
    try { transferUrl = deviceTransferUrl(req, principal.courseId, transferCode, { returnPath: req.body?.returnPath }) }
    catch (error) { return res.status(400).json({ error: error.message }) }
    store.createDeviceTransfer({
      studentId: principal.studentId,
      courseId: principal.courseId,
      transferCode,
      createdAt,
      expiresAt,
    })
    // No bearer in the URL: the transfer code IS the credential, and writing a
    // shared secret into a link that leaves the browser rebuilds what this
    // change removes.
    res.status(201).json({ transferUrl, qrSvg: classroomTransferQrSvg(transferUrl), expiresAt })
  })

  /**
   * A repair link: the same device transfer, minted by the instructor.
   *
   * The enrolment token is stored hashed and printed once, at registration. A
   * student who never connected Positron, or who is working from an address the
   * class link has never reached, has no way back: the API that issues a transfer
   * is the one that needs the token they are missing. Nobody can recite it to
   * them — the instructor holds the hash too.
   *
   * So the instructor mints it instead, and the student's own row is what it is
   * minted against. It resolves to the same student id, so their submissions,
   * their marks and their layer are the ones they land in; nothing is created.
   *
   * It carries no bearer at all: the transfer code is the credential, and the
   * student redeems it with no prior identity. The `resolveLinkAccessToken`
   * parameter stays accepted and ignored so older callers keep constructing.
   *
   * `project` is where the student lands once redeemed, and it has to be said
   * because the instructor's page does not say it. Without one the app shows the
   * manifest picker rather than opening the class. The caller supplies it — the
   * store records no project for a course, and inventing a column to hold one
   * would be a schema decision this repair does not need.
   */
  const mintRepairLink = (req, res) => {
    const student = store.getStudent(req.params.studentId)
    if (!student || student.courseId !== req.params.courseId || !student.active) {
      return res.status(404).json({ error: 'Student not found in this course' })
    }
    const project = String(req.body?.project || '').trim()
    // Same rule the project routes enforce on creation, so a repair link cannot
    // name something that could never have been a project.
    if (project && !/^[a-z0-9][a-z0-9-]*$/.test(project)) {
      return res.status(400).json({ error: 'project is not a valid project name' })
    }
    const assignmentId = String(req.body?.assignmentId || '').trim()
    let landingPath = ''
    if (assignmentId) {
      const assignment = store.workAssignment(assignmentId, student.courseId, { studentId: student.id })
      if (!assignment || assignment.courseId !== student.courseId) {
        return res.status(400).json({ error: 'assignment is not in this course' })
      }
      if (!store.getSubmission(assignmentId, student.id)) {
        return res.status(409).json({ error: 'The student has no submitted work for that assignment' })
      }
      landingPath = `/?workspace=classroom-work&assignment=${encodeURIComponent(assignmentId)}`
    }
    const createdAt = new Date().toISOString()
    const expiresAt = new Date(Date.parse(createdAt) + REPAIR_LINK_TTL_MS).toISOString()
    const transferCode = crypto.randomBytes(32).toString('base64url')
    let repairUrl
    try { repairUrl = deviceTransferUrl(req, student.courseId, transferCode, { project: project || null, returnPath: landingPath }) }
    catch (error) { return res.status(400).json({ error: error.message }) }
    store.createDeviceTransfer({ studentId: student.id, courseId: student.courseId, transferCode, createdAt, expiresAt })
    const landedRepairUrl = landingPath ? (() => { const url = new URL(repairUrl); url.searchParams.set('landing', landingPath); return url.toString() })() : repairUrl
    res.status(201).json({ student, repairUrl: landedRepairUrl, qrSvg: classroomTransferQrSvg(landedRepairUrl), expiresAt })
  }
  router.post('/courses/:courseId/students/:studentId/repair-link', instructor, mintRepairLink)

  // An instructor enrols the way a student does: per-person token, minted once,
  // hashed at rest, returned once. The first instructor for a course arrives
  // over the bootstrap path above; every one after that is minted by an
  // instructor identity already in the group.
  router.post('/courses/:courseId/instructors', instructor, (req, res) => {
    const { displayName, preferredName, pronouns, universityLogin } = req.body || {}
    const login = String(universityLogin || '').trim().toLowerCase()
    if (!displayName || !login) return res.status(400).json({ error: 'displayName and universityLogin are required' })
    if (!/^[a-z0-9._-]+$/.test(login)) return res.status(400).json({ error: 'universityLogin contains unsupported characters' })
    if (!store.getCourse(req.params.courseId)) return res.status(404).json({ error: 'Course not found' })
    const token = crypto.randomBytes(32).toString('hex')
    try {
      const instructorRow = store.registerInstructor({ courseId: req.params.courseId, displayName, preferredName, pronouns, universityLogin: login, token })
      rememberStudentToken(req, res, token)
      return res.status(201).json({ instructor: instructorRow, token })
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'That university login is already an instructor for this course' })
      throw error
    }
  })

  // Who is expected in the class, pasted as it comes: one person a line, with an
  // email somewhere in it. Nobody is let in or kept out by it.
  router.put('/courses/:courseId/class-list', instructor, (req, res) => {
    if (typeof req.body?.text !== 'string') return res.status(400).json({ error: 'text is required' })
    const people = [], unread = []
    for (const line of req.body.text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
      const email = line.match(/[^\s,;<>"()]+@[^\s,;<>"()]+/)?.[0]
      if (!email) { unread.push(line); continue }
      const name = line.replace(email, ' ').replace(/[<>"()]/g, ' ').replace(/\s+/g, ' ').replace(/^[\s,;]+|[\s,;]+$/g, '')
      people.push({ email: email.toLowerCase(), name: name || email })
    }
    res.json({ people: store.setClassList(req.params.courseId, people), unread })
  })
  router.get('/courses/:courseId/class-list', instructor, (req, res) => res.json({ people: store.classList(req.params.courseId) }))

  router.put('/courses/:courseId/schedule', instructor, (req, res) => {
    const homeworks = req.body?.homeworks
    const wrong = !Array.isArray(homeworks) ? 'homeworks must be a list'
      : homeworks.map(item => !item?.id || !item.title ? 'Every homework needs an id and a title.'
        : [item.outAt, item.dueAt].some(time => !isMoment(time)) ? `${item.id} needs outAt and dueAt, each with a time and a time zone, such as 2027-01-21T23:59:00-05:00.` : null).find(Boolean)
        || (new Set(homeworks.map(item => item.id)).size < homeworks.length ? 'Two homeworks have the same id.' : null)
    if (wrong) return res.status(400).json({ error: wrong })
    res.json({ withoutPlace: store.setSchedule(req.params.courseId, homeworks) })
  })

  router.post('/courses/:courseId/students', instructor, (req, res) => {
    const { id, displayName, preferredName, pronouns, enrollmentToken, active, layerScope } = req.body || {}
    if (!id || !(preferredName || displayName) || !enrollmentToken) return res.status(400).json({ error: 'id, preferredName, and enrollmentToken are required' })
    try {
      res.status(201).json(store.upsertStudent({ id, courseId: req.params.courseId, displayName, preferredName, pronouns, enrollmentToken, active, layerScope }))
    } catch (error) {
      if (error.code === 'STUDENT_ID_UNAVAILABLE') return res.status(409).json({ error: error.message })
      if (error.message.startsWith('invalid student layer scope:')) return res.status(400).json({ error: error.message })
      throw error
    }
  })

  router.post('/courses/:courseId/assignments', instructor, (req, res) => {
    const { id, title, dueAt, solutionsDocKey, solutionsVersion, sourceDocKey, handoutDocKey, handoutFilter, solutionFilter, bookPageFile } = req.body || {}
    if (!id || !title || !dueAt) return res.status(400).json({ error: 'id, title, and dueAt are required' })
    // The due date says what is late and when solutions open, so it has to be
    // one moment, not a day that starts at a different time in every zone.
    if (!isMoment(dueAt)) return res.status(400).json({ error: dueDateNeeds(dueAt) })
    // A homework's name is its key for every class on this server: taking one
    // from another class would leave that class's homework without its due date.
    const taken = store.getAssignment(String(id))
    if (taken && taken.courseId !== req.params.courseId) {
      return res.status(409).json({ error: `Another class already has a homework named ${id}. Choose another name.` })
    }
    if (taken && req.body.isNew) return res.status(409).json({ error: `This class already has a homework named ${id}: ${taken.title}.` })
    if (bookPageFile && (String(bookPageFile).startsWith('/') || String(bookPageFile).split('/').includes('..') || !String(bookPageFile).endsWith('.html'))) {
      return res.status(400).json({ error: 'bookPageFile must be a relative HTML path' })
    }
    res.status(201).json(store.upsertAssignment({ id, courseId: req.params.courseId, title, dueAt, solutionsDocKey, solutionsVersion, sourceDocKey, handoutDocKey, handoutFilter, solutionFilter, bookPageFile }))
  })

  // Sending a homework again with the route above also clears its solutions and
  // handout, so a new date has its own.
  router.put('/courses/:courseId/assignments/:assignmentId/due', instructor, (req, res) => {
    if (!isMoment(req.body?.dueAt)) return res.status(400).json({ error: dueDateNeeds(req.body?.dueAt) })
    const assignment = store.setDueDate(req.params.courseId, req.params.assignmentId, req.body.dueAt)
    return assignment ? res.json(forInstructor(assignment)) : res.status(404).json({ error: 'This class has no such homework.' })
  })
  router.delete('/courses/:courseId/assignments/:assignmentId', instructor, (req, res) => {
    if (store.removeUnusedAssignment(req.params.courseId, req.params.assignmentId)) return res.json({ removed: true })
    return store.getAssignment(req.params.assignmentId)?.courseId === req.params.courseId
      ? res.status(409).json({ error: 'Somebody has handed this homework in, so it stays.' })
      : res.status(404).json({ error: 'This class has no such homework.' })
  })

  router.get('/courses/:courseId/assignments', (req, res) => {
    const p = req.classroomPrincipal
    if (p.role === 'student' && p.courseId !== req.params.courseId) return res.status(403).json({ error: 'Forbidden' })
    if (p.role === 'instructor' && !store.isInstructorOf(p, req.params.courseId)) return res.status(403).json({ error: 'Forbidden' })
    const assignments = store.listWorkAssignments(req.params.courseId, p.role === 'student' ? { studentId: p.studentId } : {})
    if (store.isInstructorOf(p, req.params.courseId)) return res.json({ assignments: assignments.map(forInstructor) })
    res.json({ assignments: assignments.map(assignment => ({
      ...forStudent(assignment, p, store, projectDir, missingSolutionNotifier),
      submission: store.getSubmission(assignment.id, p.studentId),
    })) })
  })

  // One page, one asymmetry: the instructor gets the whole class, a student gets
  // the same shape holding only their own row. The student id comes from the
  // token and is never read from the path, so this cannot be aimed at anyone
  // else — the narrowing is the principal, not a parameter.
  router.get('/courses/:courseId/status', async (req, res) => {
    const p = req.classroomPrincipal
    if (p.role === 'student' && p.courseId !== req.params.courseId) return res.status(403).json({ error: 'Forbidden' })
    if (p.role === 'instructor' && !store.isInstructorOf(p, req.params.courseId)) return res.status(403).json({ error: 'Forbidden' })
    const status = store.status(req.params.courseId, p.role === 'student' ? { studentId: p.studentId } : {})
    const builds = new Map()
    for (const row of status.rows) {
      for (const cell of row.assignments) {
        if (!cell.contentRef || cell.received) continue
        if (!builds.has(cell.contentRef)) builds.set(cell.contentRef, await resolveSubmissionBuild(cell.contentRef))
        Object.assign(cell, builds.get(cell.contentRef))
      }
    }
    // The page needs to know which side of the asymmetry it is rendering, and
    // the endpoint already knows. Carrying it here saves the client asking a
    // second question about a request it has already made.
    const assignments = p.role === 'student'
      ? status.assignments.map(assignment => forStudent(assignment, p, store, projectDir, missingSolutionNotifier))
      : status.assignments.map(forInstructor)
    res.json({ ...status, assignments, viewer: { role: p.role } })
  })

  const sendExport = async (req, res, course, students, assignments, filename) => {
    try {
      if (typeof readRoomRecords !== 'function' || typeof listFeedbackRooms !== 'function') throw new Error('Feedback layer reads are not configured; no export was produced.')
      // One file at a time, straight to the reader, letting everybody else's
      // requests in between: a class's photos take minutes to send, on nights
      // when other students are handing in.
      let sent = 0
      const archive = new Zip((error, chunk, final) => {
        if (error) { res.destroy(error); return }
        res.write(chunk)
        if (final) res.end()
      })
      const emit = async (name, bytes) => {
        if (res.destroyed) throw new Error('The download was stopped.')
        sent += bytes.length
        // The ZIP format this writes cannot say where a file past 4 GB is.
        if (sent > 4_000_000_000) throw new Error('This is too much for one ZIP. Export one homework at a time.')
        if (!res.headersSent) {
          res.setHeader('Cache-Control', 'private, no-store')
          res.setHeader('Content-Type', 'application/zip')
          res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
        }
        const entry = new ZipPassThrough(name)
        archive.add(entry)
        entry.push(bytes, true)
        await new Promise(resolve => {
          if (!res.writableNeedDrain) return setImmediate(resolve)
          const go = () => { res.off('drain', go); res.off('close', go); resolve() }
          res.on('drain', go); res.on('close', go)
        })
      }
      await buildClassroomExport({ store, principal: req.classroomPrincipal, course, students, assignments,
        sourceDir, projectDir, submissionFiles, readRoomRecords, listFeedbackRooms, resolveSubmissionBuild, emit })
      archive.end()
    } catch (error) {
      console.error(`[classroom] export failed for ${course.id}:`, error)
      // Part of it is already on its way: cut it off, so the browser reports a
      // failed download rather than keeping a ZIP with work missing.
      if (res.headersSent) return res.destroy(error)
      res.status(500).json({ error: `The export could not be built: ${error.message}` })
    }
  }

  router.get('/courses/:courseId/export', instructor, async (req, res) => {
    const course = store.getCourse(req.params.courseId)
    if (!course) return res.status(404).json({ error: 'Course not found' })
    const all = store.listWorkAssignments(course.id)
    const only = typeof req.query.assignment === 'string' ? all.filter(assignment => assignment.id === req.query.assignment) : all
    if (req.query.assignment && !only.length) return res.status(404).json({ error: 'Assignment not found' })
    return sendExport(req, res, course, store.listStudents(course.id), only, `${req.query.assignment ? only[0].id : course.id}-submissions.zip`)
  })

  // The recipient is resolved from their identity, never a caller-supplied
  // student id. The builder sees only their row and returned feedback.
  router.get('/assignments/:assignmentId/mine/export', async (req, res) => {
    const principal = req.classroomPrincipal
    const assignment = store.workAssignment(req.params.assignmentId, principal.courseId, { studentId: principal.studentId || null })
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    if (principal.role !== 'student' || principal.courseId !== assignment.courseId) return res.status(403).json({ error: 'Only the student may download their own work here' })
    const student = store.getStudent(principal.studentId)
    if (!store.getSubmission(assignment.id, student.id)) return res.status(404).json({ error: 'Submission not found' })
    return sendExport(req, res, store.getCourse(assignment.courseId), [student], [assignment], `${assignment.id}-my-work.zip`)
  })

  /**
   * A homework set up in one class, asked for by a student of another: what the
   * student is told, or null. Somebody who took an earlier term is still signed
   * in there, and their work would otherwise be filed in that term unnoticed.
   * A homework nobody has set up names no class, so nothing is claimed about it.
   */
  const otherClass = (req, assignmentId, principal) => {
    const homework = principal?.role === 'student' ? store.getAssignment(assignmentId) : null
    if (!homework || homework.courseId === principal.courseId) return null
    if (store.studentOfPerson(store.personOf(principal.studentId).personId, homework.courseId)) return null
    const named = id => ({ id, title: store.getCourse(id)?.title || id })
    const homeworkCourse = named(homework.courseId), signedInCourse = named(principal.courseId)
    const readers = req.app?.locals?.classroomReaderUrls || []
    let registerUrl = null
    if (readers.length) {
      const url = new URL('app.html', readers[0])
      url.searchParams.set('course', homework.courseId)
      url.searchParams.set('workspace', 'classroom-register')
      registerUrl = url.href
    }
    return { reason: 'other-class', homeworkCourse, signedInCourse, registerUrl,
      error: `This homework is for ${homeworkCourse.title}, and you are signed in to ${signedInCourse.title}.` }
  }

  // The assignment as he marks it: each problem, and every student's answer to
  // that problem, so he can hold one exercise still and flick through the class.
  // Stored membership supplies the course for received work; registered
  // assignment metadata remains course-scoped too.
  const instructorForAssignment = (req, res, next) => {
    const courseId = store.getStudent(req.params.studentId)?.courseId || req.classroomPrincipal.courseId
    const assignment = store.workAssignment(req.params.assignmentId, courseId)
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    req.classroomAssignment = assignment
    return store.isInstructorOf(req.classroomPrincipal, assignment.courseId)
      ? next()
      : res.status(403).json({ error: 'Instructor access required' })
  }
  // One student's work for one assignment, as the instructor's own export
  // reads it: the same builder as the course export, restricted to the named
  // student. The instructor session is the only credential, so nothing is
  // minted and no student identity is borrowed; the route exists so the
  // gradebook can build one student's marked PDF from the archive.
  router.get('/assignments/:assignmentId/students/:studentId/export', instructorForAssignment, async (req, res) => {
    const assignment = req.classroomAssignment
    const student = store.getStudent(req.params.studentId)
    if (!student || student.courseId !== assignment.courseId) return res.status(404).json({ error: 'Student not found in this course' })
    if (!store.getSubmission(assignment.id, student.id, { includeDrafts: true })) return res.status(404).json({ error: 'Submission not found' })
    return sendExport(req, res, store.getCourse(assignment.courseId), [student], [assignment], `${assignment.id}-${student.id}-work.zip`)
  })

  router.get('/assignments/:assignmentId/problems', instructorForAssignment, (req, res) => {
    const view = store.problems(req.params.assignmentId, req.classroomAssignment.courseId)
    if (!view) return res.status(404).json({ error: 'Assignment not found' })
    res.json(view)
  })

  router.get('/assignments/:assignmentId', (req, res) => {
    const p = req.classroomPrincipal
    const assignment = store.workAssignment(req.params.assignmentId, p.courseId, p.role === 'student' ? { studentId: p.studentId } : {})
    if (!assignment) {
      const refusal = otherClass(req, req.params.assignmentId, p)
      const homework = !refusal && p.role === 'student' && store.getAssignment(req.params.assignmentId)
      if (homework) return res.json(forStudent(homework, { ...p, ...{ studentId: store.studentOfPerson(store.personOf(p.studentId).personId, homework.courseId)?.id } }, store, projectDir, missingSolutionNotifier))
      return refusal ? res.status(409).json(refusal) : res.status(404).json({ error: 'Assignment not found' })
    }
    if (p.role === 'student' && p.courseId !== assignment.courseId) return res.status(403).json({ error: 'Forbidden' })
    res.json(forStudent(assignment, p, store, projectDir, missingSolutionNotifier))
  })

  if (readIssuedTemplate || deriveHandout) router.get('/assignments/:assignmentId/handout.zip', async (req, res) => {
    const assignment = store.getAssignment(req.params.assignmentId)
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    const p = req.classroomPrincipal
    if (p.role === 'student' && p.courseId !== assignment.courseId) return res.status(403).json({ error: 'Forbidden' })
    try {
      const archive = assignment.templateSourceEnvironment
        ? (await readIssuedTemplate(assignment, { includeArchive: true })).archive
        : await deriveHandout({
        sourceDocKey: assignment.templateDocKey || assignment.sourceDocKey,
        sourceVersion: assignment.templateVersion,
        handoutFilter: assignment.handoutFilter,
        templateSourceFile: assignment.templateSourceFile,
        assignmentId: assignment.id,
      })
      res.setHeader('Content-Type', 'application/zip')
      res.setHeader('Content-Disposition', `attachment; filename="${assignment.id}-handout.zip"`)
      res.setHeader('Content-Length', archive.length)
      res.end(archive)
    } catch (error) {
      console.error(`[classroom] handout derivation failed for ${assignment.id}:`, error)
      res.status(409).json({ error: `The assignment handout is not ready: ${error.message}` })
    }
  })

  if (resolveTemplateVersion || readIssuedTemplate) router.put('/assignments/:assignmentId/template', instructorForAssignment, async (req, res) => {
    const { templateDocKey, templateFile = null, templateSourceFile = null,
      templateSourceEnvironment = null, templateVersion: issuedRevision = null,
      templateArchiveFile = null, templateSha256 = null } = req.body || {}
    if (!templateDocKey) return res.status(400).json({ error: 'templateDocKey is required' })
    try {
      if (templateSourceEnvironment) {
        const tuple = { templateDocKey, templateFile, templateSourceFile, templateSourceEnvironment,
          templateVersion: issuedRevision, templateArchiveFile, templateSha256 }
        const verified = await readIssuedTemplate(tuple)
        return res.json(store.freezeTemplate(req.params.assignmentId, { ...tuple, templateBuildTree: verified.buildTree }))
      }
      if (templateArchiveFile || templateSha256) throw new Error('issued archive freeze requires its explicit configured source environment')
      const templateVersion = await resolveTemplateVersion(templateDocKey)
      res.json(store.freezeTemplate(req.params.assignmentId, { templateDocKey, templateVersion, templateFile, templateSourceFile }))
    } catch (error) {
      const status = error.message.includes('not found') ? 404 : 409
      res.status(status).json({ error: error.message })
    }
  })

  // A student asking for their own work, without naming themselves. Their id
  // comes from their token, so there is no path here that can be pointed at
  // somebody else's submission by editing a URL.
  router.get('/assignments/:assignmentId/mine', (req, res) => {
    const p = req.classroomPrincipal
    if (refuseOtherReader(req, res)) return
    if (p.role !== 'student') return res.status(400).json({ error: 'Only a student has a submission of their own' })
    const row = store.getSubmission(req.params.assignmentId, p.studentId)
    if (!row) {
      const [waiting] = store.receipts(req.params.assignmentId, [p.studentId]).filter(receipt => receipt.problem)
      if (waiting) return res.json({ assignmentId: req.params.assignmentId, studentId: p.studentId, submittedAt: waiting.submittedAt, waiting: true })
      return res.status(404).json({ error: 'Not submitted yet' })
    }
    res.json(row)
  })

  // Who the caller is, by their token alone.
  //
  // The book surface needs this: a student reading the book has no assignment
  // in hand, but their annotations go to a room named for them, so the page has
  // to know who they are before it can open one. Same rule as `/mine` above —
  // the id comes from the token and the request cannot name anyone else.
  //
  // An instructor gets `role: 'instructor'` and no student id; they choose whose
  // overlay to read, and that choice is checked where it is made.
  // The name comes back with the id because the classroom surface says who is
  // reading it — the registered name, not the tlda identity the page would
  // otherwise show. It is the caller's own name, from the caller's own token.
  router.get('/me', (req, res) => {
    const p = req.classroomPrincipal
    if (p.role === 'student') return res.json({ role: 'student', studentId: p.studentId, courseId: p.courseId, displayName: p.displayName, preferredName: p.preferredName || p.displayName, pronouns: p.pronouns || null })
    // The name is the instructor's own, from their own token — the same rule as
    // the student branch above. The course row's name is the course's, and
    // reading it here is what put the instructor's identity on a column that
    // describes somebody else. `?course=` stays as the course being asked
    // about, and a caller asking about a course they are not a member of is
    // refused rather than answered.
    const courseId = String(req.query?.course || p.courseId || '')
    if (!courseId) return res.status(400).json({ error: 'course is required' })
    if (!store.isInstructorOf(p, courseId)) return res.status(403).json({ error: 'Forbidden' })
    const course = store.getCourse(courseId)
    if (!course) return res.status(404).json({ error: 'Course not found' })
    // A MISSING NAME IS A MISSING NAME, NOT A MISSING IDENTITY.
    //
    // This refused the whole call with 409 when `preferred_name` was empty. The
    // column was added by `c6801c53e` with a bare ALTER TABLE and no backfill,
    // so every course predating it was null forever — qtm285 among them, which
    // was every real course on the teaching box. The same commit gave students
    // `COALESCE(preferred_name, display_name)` and gave courses this refusal:
    // same field, same commit, opposite treatment.
    //
    // What it cost was not a badge. `useSolutionChapterMarking` asks who you are
    // before it installs and returns on a null identity, so the solution
    // chapter's marking never installed at all and the only visible trace was a
    // toast about a name.
    //
    // There is nothing to guard now: the store backfills the column and holds it
    // NOT NULL, so a course that exists has a name. The guard is gone rather
    // than kept as a fallback, because a fallback here would be unreachable code
    // standing where the failure used to be.
    res.json({ role: 'instructor', instructorId: p.instructorId, courseId, displayName: p.displayName, preferredName: p.preferredName || p.displayName, pronouns: p.pronouns || null })
  })

  router.get('/assignments/:assignmentId/submissions/:studentId', (req, res) => {
    const { assignmentId, studentId } = req.params
    // Only the course's own instructor is told that nothing was handed in.
    const instructs = store.isInstructorOf(req.classroomPrincipal, store.getStudent(studentId)?.courseId)
    if (!instructs && !canReadStudent(req.classroomPrincipal, assignmentId, studentId, store)) return res.status(403).json({ error: 'Forbidden' })
    const row = store.getSubmission(assignmentId, studentId, { includeDrafts: instructs })
    if (!row) return res.status(404).json({ error: 'Submission not found' })
    res.json(row)
  })

  router.get('/assignments/:assignmentId/submissions/:studentId/archive/:archiveFile', async (req, res) => {
    const { assignmentId, studentId } = req.params
    const student = store.getStudent(studentId)
    if (!student || !ownsStudent(req.classroomPrincipal, studentId, store, student.courseId)) return res.status(403).json({ error: 'Forbidden' })
    const submission = store.getSubmission(assignmentId, studentId)
    const artifact = submission && store.submissionArtifact(submission.contentRef)
    if (!artifact) return res.status(404).json({ error: 'No received archive for this submission' })
    res.set('Cache-Control', 'private, no-store')
    try { res.attachment('submission.zip').send(await submissionFiles.read(submission.contentRef, req.params.archiveFile)) }
    catch (error) { res.status(error.code === 'ENOENT' ? 404 : 500).json({ error: `The received archive could not be read: ${error.message}` }) }
  })

  // A hand-in from a signed-in student is never refused. In the fall students
  // were turned away for our own mistakes, a wrong header or a homework nobody
  // had set up, and stopped trying. Whatever is odd about one is for the
  // instructor to sort out afterwards; the student's work is in, at this time.
  //
  // Only an upload that brings no bytes at all is not a hand-in, and one cut off
  // halfway must never be taken for one.
  const UNNAMED = 'unnamed'
  const receiveHandIn = (req, res, namedAssignment, sender) => {
    // The receipt says when it began to arrive: a slow connection neither makes
    // work late nor puts it after work that was handed in later.
    const submittedAt = new Date().toISOString()
    const press = typeof req.query?.press === 'string' && /^[\w-]{8,64}$/.test(req.query.press) ? req.query.press : null
    const assignmentId = /[/\\\0]/.test(namedAssignment) || ['', '.', '..'].includes(namedAssignment) ? UNNAMED : namedAssignment
    const homework = store.getAssignment(assignmentId)
    // Somebody in both classes is handed in where the homework belongs,
    // whichever one this browser or editor is signed in to.
    const elsewhere = homework && homework.courseId !== sender.courseId
    const student = (elsewhere && store.studentOfPerson(store.personOf(sender.id).personId, homework.courseId)) || sender

    const chunks = []
    let settled = false
    const fail = (code, body) => {
      if (settled) return
      settled = true
      res.status(code).json(body)
    }
    req.on('aborted', () => fail(400, { error: 'The upload stopped before it finished. Nothing was recorded — please upload again.' }))
    req.on('error', error => fail(400, { error: `The upload failed in transit: ${error.message}. Nothing was recorded.` }))
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', async () => {
      if (settled) return
      const archive = Buffer.concat(chunks)
      if (!archive.length) return fail(422, { error: 'The upload was empty — no file bytes arrived.' })

      const read = readHandIn(archive, { pagePath: typeof req.query?.pagePath === 'string' ? req.query.pagePath : null })
      const title = id => store.getCourse(id)?.title || id
      const problem = [
        assignmentId === UNNAMED ? 'The file doesn’t say which homework it is.'
          : homework && homework.courseId !== student.courseId ? `It’s homework for ${title(homework.courseId)}, and they’re signed in to ${title(student.courseId)}.`
          // A class with nothing set up takes work under any name, as it comes.
          : !homework && store.listAssignments(student.courseId).length ? `The class has no homework named ${assignmentId}.` : null,
        read.unreadable,
      ].filter(Boolean).join(' ') || null
      const sha256 = crypto.createHash('sha256').update(archive).digest('hex')
      // The student's own clock, so it is shown beside our time and never instead of it.
      const pressed = Date.parse(String(req.headers['x-tlda-pressed-at'] || ''))
      const pressedAt = pressed < Date.now() - 60_000 ? new Date(pressed).toISOString() : null

      let contentRef, archiveFile
      try {
        contentRef = (!problem && store.getSubmission(assignmentId, student.id)?.contentRef)
          || `${problem ? 'odd' : 'submission'}-${crypto.createHash('sha256').update(JSON.stringify([assignmentId, student.id])).digest('hex')}`
        archiveFile = await submissionFiles.save(contentRef, archive)
        if (settled || req.aborted) { await submissionFiles.discard(contentRef, archiveFile); return }
        const kept = { archiveFile, assignmentId, studentId: student.id, contentRef, title: read.title, sha256, pressedAt, press, submittedAt,
          pagePath: read.pagePath ? submissionFiles.pagePath(archiveFile, read.pagePath) : null }
        const submission = problem ? store.keepOddHandIn({ ...kept, problem })
          : store.submit({ ...kept, answerIds: read.answerIds, buildFailed: read.buildFailed })
        // Sent again after a lost answer: the first receipt and its file stand.
        if (submission.archiveFile !== archiveFile) await submissionFiles.discard(contentRef, archiveFile)
        archiveFile = null // The committed receipt owns this immutable file now.
        settled = true
        if (problem) return res.json({ assignmentId, studentId: student.id, submittedAt: submission.submittedAt, waiting: true, name: student.displayName })
        res.json({ ...submission, name: student.displayName, qmdPath: read.qmdPath, answerIds: read.answerIds,
          pageUrl: `/docs/${encodeURIComponent(contentRef)}/${submission.pagePath.split('/').map(encodeURIComponent).join('/')}`,
          archiveUrl: `/api/classroom/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(student.id)}/archive/${submission.archiveFile}` })
      } catch (error) {
        if (archiveFile) {
          try { await submissionFiles.discard(contentRef, archiveFile) }
          catch (cleanupError) {
            error = new AggregateError([error, cleanupError], `${error.message}; the unaccepted archive could not be removed: ${cleanupError.message}`)
          }
        }
        console.error(`[classroom] could not store submission ${contentRef}:`, error)
        fail(500, { error: `The archive and receipt could not be saved: ${error.message}. Any previously accepted submission is unchanged.` })
      }
    })
  }

  // What is waiting to be put in its place, and the one press that does it.
  const waitingHandIn = (req, res) => {
    const found = store.needsSorting(req.params.courseId).find(row => row.archiveFile === req.params.archiveFile)
    if (!found) res.status(404).json({ error: 'This hand-in isn’t waiting any more.' })
    return found
  }
  router.get('/courses/:courseId/hand-ins/:archiveFile', instructor, async (req, res) => {
    const odd = waitingHandIn(req, res)
    if (!odd) return
    res.set('Cache-Control', 'private, no-store')
    try { res.attachment('hand-in.zip').send(await submissionFiles.read(odd.contentRef, odd.archiveFile)) }
    catch (error) { res.status(500).json({ error: `The file could not be read: ${error.message}` }) }
  })
  router.post('/courses/:courseId/hand-ins/:archiveFile/place', instructor, async (req, res) => {
    const odd = waitingHandIn(req, res)
    if (!odd) return
    const { assignmentId } = req.body || {}
    const student = store.getStudent(String(req.body?.studentId || ''))
    if (student?.courseId !== req.params.courseId || store.getAssignment(String(assignmentId || ''))?.courseId !== req.params.courseId) {
      return res.status(400).json({ error: 'Choose one of this class’s homeworks and one of its students.' })
    }
    // A copy, in the folder it now belongs to: the file it came as is never moved.
    const bytes = await submissionFiles.read(odd.contentRef, odd.archiveFile)
    const contentRef = store.getSubmission(assignmentId, student.id)?.contentRef
      || `submission-${crypto.createHash('sha256').update(JSON.stringify([assignmentId, student.id])).digest('hex')}`
    const copy = await submissionFiles.save(contentRef, bytes)
    const read = readHandIn(bytes, { pagePath: odd.pagePath ? submissionFiles.entryPath(odd.archiveFile, odd.pagePath) : null })
    const placed = store.placeHandIn(odd.archiveFile, { assignmentId, studentId: student.id, contentRef, copy, answerIds: read.answerIds || [],
      title: read.title ?? null, buildFailed: read.unreadable ? true : read.buildFailed, pagePath: submissionFiles.pagePath(copy, read.pagePath || TEXT_PAGE) })
    if (!placed) { await submissionFiles.discard(contentRef, copy); return res.status(404).json({ error: 'This hand-in isn’t waiting any more.' }) }
    res.json(placed)
  })
  // Whether something of this student's arrived under a homework's name, for a
  // plugin whose answer was lost: also when it is waiting to be sorted.
  router.get('/assignments/:assignmentId/receipts', (req, res) => {
    const p = req.classroomPrincipal
    if (p.role !== 'student') return res.status(400).json({ error: 'Only a student has hand-ins of their own' })
    const person = store.personOf(p.studentId).personId
    const homework = store.getAssignment(req.params.assignmentId)
    const other = homework && homework.courseId !== p.courseId ? store.studentOfPerson(person, homework.courseId)?.id : null
    res.json({ handIns: store.receipts(req.params.assignmentId, [p.studentId, ...(other ? [other] : [])]) })
  })

  // A student never supplies their own id. The enrollment token is the
  // identity, and the assignment page is the assignment.
  router.post('/assignments/:assignmentId/mine/upload', (req, res) => {
    const p = req.classroomPrincipal
    if (refuseOtherReader(req, res)) return
    if (p.role !== 'student') return res.status(400).json({ error: 'Only a student can upload work of their own' })
    return receiveHandIn(req, res, req.params.assignmentId, store.getStudent(p.studentId))
  })

  router.post('/assignments/:assignmentId/submissions/:studentId/upload', (req, res) => {
    const student = store.getStudent(req.params.studentId)
    if (!student?.active || !ownsStudent(req.classroomPrincipal, student.id, store, student.courseId)) return res.status(403).json({ error: 'Forbidden' })
    return receiveHandIn(req, res, req.params.assignmentId, student)
  })

  /**
   * Run a hand-in's build again, when the last one failed.
   *
   * The narrow answer to work that is accepted, stored, and unrenderable. A
   * build is keyed on the source revision, so once a submission's build has
   * failed nothing re-runs it: re-uploading the student's own bytes yields the
   * same revision and the source transaction does nothing, and a submission has
   * no daemon binding for `rebuildLinkedProject` to use. Before this, a hand-in
   * broken by a server bug stayed broken after the bug was fixed, and the only
   * way out was to edit the student's file.
   *
   * SCOPED TO A SUBMISSION ON PURPOSE. The project is read off the submission
   * record rather than taken from the caller, so this cannot name an arbitrary
   * project and cannot become a general rebuild API. It re-runs the revision
   * that is already accepted — it never proposes a new one, and never touches
   * stored source.
   *
   * A build that has not failed is refused rather than re-run, and the refusal
   * says which state it is in: re-running a successful build is a different
   * request and belongs to whoever wants to make it.
   */
  if (rerunFailedBuild) router.post('/assignments/:assignmentId/submissions/:studentId/rerender', instructorForAssignment, async (req, res) => {
    const { assignmentId, studentId } = req.params
    const submission = store.getSubmission(assignmentId, studentId, { includeDrafts: true })
    if (!submission) return res.status(404).json({ error: `${studentId} has not handed in ${assignmentId}, so there is no build to re-run.` })

    const project = submission.contentRef
    const result = await rerunFailedBuild(project)
    if (!result.ok) {
      const at = result.revision ? ` for revision ${result.revision.slice(0, 12)}` : ''
      const detail = {
        'no-accepted-revision': 'it has no accepted revision, so there is nothing to build',
        'no-build-record': `the queue holds no record of a build${at}`,
      }[result.reason] || `its build${at} is ${result.reason}, and only a failed build is re-run`
      return res.status(409).json({ error: `${project} was not re-run: ${detail}.`, state: result.reason })
    }
    res.json({ project, revision: result.revision, state: result.state, previousState: result.previousState })
  })

  router.post('/assignments/:assignmentId/submissions/:studentId/feedback', instructorForAssignment, (req, res) => {
    const { title, text, attached = true } = req.body || {}
    if (!title || !text) return res.status(400).json({ error: 'title and text are required' })
    const id = store.addFeedback({ assignmentId: req.params.assignmentId, studentId: req.params.studentId, title, text, attached })
    res.status(201).json({ id })
  })

  const missingSubmission = error => /submission not found/i.test(error?.message || '')

  router.post('/assignments/:assignmentId/submissions/:studentId/grade', instructorForAssignment, (req, res) => {
    try {
      res.json(store.setStatus(req.params.assignmentId, req.params.studentId, 'graded'))
    } catch (error) {
      if (!missingSubmission(error)) throw error
      res.status(404).json({ error: 'Submission not found' })
    }
  })

  /**
   * Put a copy of `sticky`, and of every recording it plays, into `roomId`:
   * the one move behind Return and Send. Answers with what it placed, or with
   * the response it already sent when it could not.
   */
  // Where a sticky sits beside its solution, carried with the copy: each
  // layer places it against its own rendering of the page (`src/classroom/stickyAnchor.ts`).
  const stickyAnchor = (sticky) => {
    const anchor = sticky?.meta?.anchor
    return anchor && typeof anchor.exerciseId === 'string' && Number.isFinite(anchor.dy)
      ? { anchor: { exerciseId: anchor.exerciseId, dy: anchor.dy, ...(Number.isFinite(anchor.dx) ? { dx: anchor.dx } : {}) } }
      : {}
  }
  const sendSticky = async (req, res, { assignment, submission, roomId, meta }) => {
    const bookRoomId = String(req.body?.bookRoomId || '')
    // A received file is its own annotation document. Old solution-based
    // threads keep their recorded chapter; neither path accepts another file.
    const documents = [assignment?.solutionsDocKey,
      submission?.archiveFile ? submission.contentRef : null].filter(Boolean)
    const documentKey = documents.find(name => bookRoomId === `doc-${name}`)
    if (!documentKey) {
      res.status(409).json({ error: 'The feedback room is not this received file or its recorded solutions chapter' })
      return null
    }
    if (typeof putRoomRecords !== 'function') throw new Error('room writes are not configured')
    const sticky = req.body?.sticky
    if (sticky?.typeName !== 'shape' || sticky?.type !== 'av-sticky') {
      res.status(400).json({ error: `Only a sticky can be sent; got ${sticky?.typeName ?? 'nothing'} ${sticky?.type ?? ''}`.trim() })
      return null
    }
    const recordingId = String(sticky.props?.recordingId || '')
    if (!RECORDING_ID.test(recordingId)) {
      res.status(400).json({ error: `The sticky's recording id ${JSON.stringify(recordingId)} is not one` })
      return null
    }
    if (sticky.props.doc !== documentKey) {
      res.status(409).json({ error: `The sticky was recorded under ${sticky.props.doc}, not the selected annotation document ${documentKey}` })
      return null
    }
    let copiedId
    try {
      copiedId = copyStickyRecording(documentKey, recordingId, roomId, projectDir)
    } catch (error) {
      if (!(error instanceof StickyCopyError)) throw error
      res.status(404).json({ error: error.message })
      return null
    }
    const shapeId = `shape:sent-${crypto.randomBytes(8).toString('hex')}`
    const placed = await putRoomRecords(roomId, [{
      ...sticky,
      id: shapeId,
      isLocked: false,
      props: { ...sticky.props, recordingId: copiedId },
      meta: { ...meta, ...stickyAnchor(sticky) },
    }])
    if (!placed.includes(shapeId)) {
      res.status(500).json({ error: `The sticky's copy ${shapeId} was written to ${roomId} but is not there on reading it back` })
      return null
    }
    return { roomId, shapeId, recordingId: copiedId }
  }

  // Return a marking sticky: a copy of it, and of its recording, to the student
  // whose answer it marks, in their own layer on the chapter it was written on.
  // The marker keeps theirs. The copy carries the thread it belongs to, so the
  // student can reply and send the reply back. See docs/layer-to-frame.md.
  router.post('/assignments/:assignmentId/submissions/:studentId/return-sticky', instructorForAssignment, async (req, res) => {
    try {
      const problemId = String(req.body?.problemId || '')
      const bookRoomId = String(req.body?.bookRoomId || '')
      if (!problemId || !bookRoomId) return res.status(400).json({ error: 'A returned sticky needs the problem it marks and the chapter room it was written on' })
      const submission = store.getSubmission(req.params.assignmentId, req.params.studentId, { includeDrafts: true })
      if (!submission) return res.status(404).json({ error: 'Submission not found' })
      const assignment = req.classroomAssignment
      const marker = req.classroomPrincipal
      const sent = await sendSticky(req, res, {
        assignment,
        submission,
        roomId: studentOverlayRoomId(bookRoomId, req.params.studentId),
        meta: {
          thread: {
            assignmentId: req.params.assignmentId,
            problemId,
            studentId: req.params.studentId,
            studentName: String(req.body.sticky?.meta?.marks?.studentName || req.params.studentId),
            instructorId: marker.instructorId,
            instructorName: marker.preferredName || marker.displayName || marker.instructorId,
            bookRoomId,
          },
        },
      })
      if (!sent) return
      res.json({ ...store.returnFeedback(req.params.assignmentId, req.params.studentId), returnedSticky: sent })
    } catch (error) {
      if (!missingSubmission(error)) throw error
      res.status(404).json({ error: 'Submission not found' })
    }
  })

  // Send a reply back: the student whose answer a thread is about sends their
  // reply sticky to the instructor who returned to them, into that
  // instructor's own layer on the same chapter. Changes nothing about the
  // submission's status.
  router.post('/assignments/:assignmentId/submissions/:studentId/reply-sticky', async (req, res) => {
    const principal = req.classroomPrincipal
    if (principal?.role !== 'student' || principal.studentId !== req.params.studentId) {
      return res.status(403).json({ error: 'Only the student whose answer this thread is about sends a reply in it' })
    }
    const student = store.getStudent(principal.studentId)
    const assignment = student && store.workAssignment(req.params.assignmentId, student.courseId, { studentId: student.id })
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    const submission = store.getSubmission(req.params.assignmentId, req.params.studentId, { includeDrafts: true })
    if (!submission) return res.status(404).json({ error: 'Submission not found' })
    const problemId = String(req.body?.problemId || '')
    const bookRoomId = String(req.body?.bookRoomId || '')
    const instructorId = String(req.body?.instructorId || '')
    if (!problemId || !bookRoomId || !instructorId) return res.status(400).json({ error: 'A reply needs the problem, the chapter room and the instructor it goes to' })
    const instructor = store.getInstructor(instructorId)
    if (!instructor || !store.isInstructorOf({ role: 'instructor', instructorId, courseId: assignment.courseId }, assignment.courseId)) {
      return res.status(404).json({ error: `${instructorId} is not an instructor of this course` })
    }
    const sent = await sendSticky(req, res, {
      assignment,
      submission,
      roomId: studentOverlayRoomId(bookRoomId, instructorId),
      meta: {
        thread: {
          assignmentId: req.params.assignmentId,
          problemId,
          studentId: req.params.studentId,
          studentName: principal.preferredName || principal.displayName || req.params.studentId,
          instructorId,
          instructorName: instructor.preferredName || instructor.displayName || instructorId,
          bookRoomId,
        },
      },
    })
    if (!sent) return
    res.json({ sentSticky: sent })
  })

  if (draftManager) {
    attachClassroomDraftApiRoutes(router, { store, draftManager, qrSvg: classroomTransferQrSvg, readRoomRecords })
  }

  return router
}
