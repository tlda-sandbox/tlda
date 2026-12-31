import crypto from 'node:crypto'
import {
  approvedReaderOrigins,
  EMBEDDED_CLASSROOM_COOKIE,
  requestOrigin,
  setClassroomCookie,
} from './classroom-reader-session.mjs'
import {
  base64urlDecode,
  deterministicUserHandle,
  generateWebAuthnChallenge,
  MAX_PASSKEYS_PER_PRINCIPAL,
  resolveWebAuthnRp,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  WEBAUTHN_ALGORITHMS,
  WEBAUTHN_CHALLENGE_TTL_MS,
  WebAuthnValidationError,
} from './classroom-webauthn.mjs'

function extractChallengeFromBody(body) {
  const explicit = typeof body?.challenge === 'string' && body.challenge.trim() ? body.challenge.trim() : ''
  const rawClientData = body?.credential?.response?.clientDataJSON
  let fromClientData = ''
  if (typeof rawClientData === 'string' && rawClientData.trim()) {
    const bytes = base64urlDecode(rawClientData.trim(), { label: 'clientDataJSON', maxBytes: 16 * 1024 })
    let parsed
    try {
      parsed = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new WebAuthnValidationError('Malformed clientDataJSON')
    }
    if (typeof parsed?.challenge === 'string') fromClientData = parsed.challenge
  }
  if (explicit && fromClientData && explicit !== fromClientData) {
    throw new WebAuthnValidationError('WebAuthn challenge mismatch')
  }
  const challenge = explicit || fromClientData
  if (!challenge) throw new WebAuthnValidationError('WebAuthn challenge is required')
  return challenge
}

export const ALREADY_JOINED = 'Somebody has already joined this class with that email. If it was you, sign in with your passkey. If you’ve lost it, or it wasn’t you, ask your instructor for a link.'

/** Why nobody can join a class now, or null when they can. */
export function joinRefusal(store, courseId) {
  const course = store.getCourse(courseId)
  if (!course) return { status: 404, error: 'Course not found' }
  return course.closed ? { status: 410, error: `${course.title} has ended, so nobody new can join it.` } : null
}

function handleWebAuthnError(res, error) {
  if (error instanceof WebAuthnValidationError) {
    return res.status(error.status || 400).json({ error: error.message })
  }
  if (error?.code === 'PASSKEY_LIMIT_REACHED') {
    return res.status(409).json({ error: error.message })
  }
  if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) {
    return res.status(409).json({ error: 'This passkey is already saved for this course' })
  }
  throw error
}

/** What a device files a passkey under: a new one for the same handle replaces the old, so a person has one, not one per class. */
const handleFor = (who, courseId) => who.personId && who.personId !== who.principalId
  ? { courseId: '', principalType: 'person', principalId: who.personId }
  : { courseId, principalType: who.principalType, principalId: who.principalId }

export function installClassroomPasskeyRoutes(router, {
  store,
  resolvePrincipal,
  signInClassroomBrowser,
  cookieOnly = false,
  configuredRpId = null,
}) {
  const rpForRequest = (req) => {
    const allowedOrigins = [...new Set([requestOrigin(req), ...approvedReaderOrigins(req)])]
    // One passkey for the class site and the class server when both are under
    // the configured name; any other approved site keeps passkeys of its own.
    const shared = req.app?.locals?.classroomPasskeyDomain
    const host = (() => { try { return new URL(req.headers.origin).hostname } catch { return '' } })()
    const rpOverride = configuredRpId ?? (shared && (host === shared || host.endsWith(`.${shared}`)) ? shared : null)
    return resolveWebAuthnRp({ origin: req.headers.origin, allowedOrigins, configuredRpId: rpOverride })
  }

  const activePrincipal = (req, courseId) => {
    const principal = resolvePrincipal(req, store)
    if (!principal) return null
    if (principal.role === 'student' && principal.studentId && principal.courseId === courseId) {
      const student = store.getStudent(principal.studentId)
      if (!student || !student.active || student.courseId !== courseId) return null
      return {
        principalType: 'student',
        principalId: student.id,
        personId: store.personOf(student.id).personId,
        displayName: student.displayName,
        userName: store.personOf(student.id).universityLogin || student.displayName,
      }
    }
    if (principal.role === 'instructor' && principal.instructorId && store.isInstructorOf(principal, courseId)) {
      const instructor = store.getInstructor(principal.instructorId)
      if (!instructor || instructor.active === 0 || instructor.courseId !== courseId) return null
      return {
        principalType: 'instructor',
        principalId: instructor.id,
        displayName: instructor.displayName,
        userName: instructor.displayName,
      }
    }
    return null
  }

  // Unauthenticated passkey sign-in endpoints (origin-checked against owning
  // backend + approved reader origins; mounted before the principal gate).
  router.post('/courses/:courseId/passkeys/authenticate/options', (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const courseId = req.params.courseId
    if (!store.getCourse(courseId)) return res.status(404).json({ error: 'Course not found' })
    try {
      const { expectedOrigin, expectedRpId } = rpForRequest(req)
      const challenge = generateWebAuthnChallenge()
      const createdAt = new Date().toISOString()
      const expiresAt = new Date(Date.parse(createdAt) + WEBAUTHN_CHALLENGE_TTL_MS).toISOString()
      store.createWebAuthnChallenge({
        courseId,
        kind: 'authenticate',
        challenge,
        expectedOrigin,
        expectedRpId,
        createdAt,
        expiresAt,
      })
      return res.json({
        challenge,
        rpId: expectedRpId,
        timeout: 60000,
        userVerification: 'preferred',
        allowCredentials: [],
      })
    } catch (error) {
      return handleWebAuthnError(res, error)
    }
  })

  router.post('/courses/:courseId/passkeys/authenticate/verify', (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const courseId = req.params.courseId
    if (!store.getCourse(courseId)) return res.status(404).json({ error: 'Course not found' })
    try {
      const { expectedOrigin, expectedRpId } = rpForRequest(req)
      const credential = req.body?.credential
      const credentialId = typeof credential?.id === 'string' && credential.id.trim()
        ? credential.id.trim()
        : (typeof credential?.rawId === 'string' ? credential.rawId.trim() : '')
      if (!credentialId) {
        throw new WebAuthnValidationError('Passkey credential id is required')
      }
      const challenge = extractChallengeFromBody(req.body)
      // Atomic single-use challenge consumption BEFORE cryptographic verification
      // so a failed or replayed ceremony can never be retried against the same challenge.
      const consumed = store.consumeWebAuthnChallenge({
        courseId,
        kind: 'authenticate',
        challenge,
      })
      if (consumed.status === 'invalid') return res.status(400).json({ error: 'Passkey sign-in challenge is invalid' })
      if (consumed.status === 'used') return res.status(409).json({ error: 'This passkey sign-in request has already been used; try again.' })
      if (consumed.status === 'expired') return res.status(410).json({ error: 'This passkey sign-in request expired; try again.' })
      if (consumed.challenge.expectedOrigin !== expectedOrigin || consumed.challenge.expectedRpId !== expectedRpId) {
        return res.status(403).json({ error: 'Passkey sign-in origin does not match the issued challenge' })
      }

      const storedPasskey = store.findActivePasskey({ courseId, rpId: expectedRpId, credentialId })
      if (!storedPasskey) {
        return res.status(401).json({ error: 'This passkey is not active for this course.' })
      }

      const { newSignCount } = verifyAuthenticationResponse({
        credential,
        storedPasskey,
        expectedChallenge: consumed.challenge.challenge,
        expectedOrigin,
        expectedRpId,
      })

      if (storedPasskey.principalType === 'student') {
        let student = store.getStudent(storedPasskey.principalId)
        if (student?.active && student.courseId !== courseId) {
          // The same person's passkey, made in another class.
          const person = store.personOf(student.id)
          student = store.studentOfPerson(person.personId, courseId)
          if (!student && req.body?.join !== true) {
            return res.status(403).json({ reason: 'not-joined', error: `You haven’t joined ${store.getCourse(courseId).title} yet.` })
          }
          if (!student) {
            const refused = joinRefusal(store, courseId)
            if (refused) return res.status(refused.status).json({ error: refused.error })
            try { student = store.registerStudent({ courseId, ...person, enrollmentToken: crypto.randomBytes(32).toString('hex') }) }
            catch (error) {
              if (!String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) throw error
              return res.status(409).json({ error: ALREADY_JOINED })
            }
          }
        }
        if (!student || !student.active || student.courseId !== courseId) {
          return res.status(401).json({ error: 'This Classroom account is no longer active for this course.' })
        }
        store.recordPasskeyUse({ id: storedPasskey.id, signCount: newSignCount })
        const enrollmentToken = crypto.randomBytes(32).toString('hex')
        store.issueStudentPasskeySession({ studentId: student.id, courseId, enrollmentToken })
        signInClassroomBrowser(req, res, store, enrollmentToken)
        return res.json({
          role: 'student',
          account: { id: `student:${student.id}`, displayName: student.displayName },
          student,
          ...(!cookieOnly && { enrollmentToken }),
        })
      }

      if (storedPasskey.principalType === 'instructor') {
        const instructor = store.getInstructor(storedPasskey.principalId)
        if (!instructor || instructor.active === 0 || instructor.courseId !== courseId) {
          return res.status(401).json({ error: 'This Classroom instructor account is no longer active for this course.' })
        }
        store.recordPasskeyUse({ id: storedPasskey.id, signCount: newSignCount })
        const sessionToken = crypto.randomBytes(32).toString('hex')
        store.createInstructorBrowserSession({ instructorId: instructor.id, sessionToken })
        signInClassroomBrowser(req, res, store, sessionToken)
        if (approvedReaderOrigins(req).includes(expectedOrigin) && requestOrigin(req).startsWith('https://')) {
          const embeddedToken = crypto.randomBytes(32).toString('hex')
          store.createInstructorBrowserSession({ instructorId: instructor.id, sessionToken: embeddedToken })
          setClassroomCookie(req, res, EMBEDDED_CLASSROOM_COOKIE, embeddedToken, { embedded: true })
        }
        return res.json({
          role: 'instructor',
          account: { id: `instructor:${instructor.id}`, displayName: instructor.displayName },
          instructor: { id: instructor.id, courseId: instructor.courseId, displayName: instructor.displayName },
        })
      }

      return res.status(401).json({ error: 'Unrecognized passkey principal' })
    } catch (error) {
      return handleWebAuthnError(res, error)
    }
  })

  // Authenticated passkey management & enrollment endpoints.
  router.get('/courses/:courseId/passkeys', (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const courseId = req.params.courseId
    const who = activePrincipal(req, courseId)
    if (!who) return res.status(401).json({ error: 'Sign in to this course to view your passkeys.' })
    const passkeys = store.listPasskeys({ courseId, principalType: who.principalType, principalId: who.principalId })
      .map(({ id, label, rpId, transports, createdAt, lastUsedAt }) => ({ id, label, rpId, transports, createdAt, lastUsedAt }))
    return res.json({ passkeys })
  })

  router.post('/courses/:courseId/passkeys/register/options', (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const courseId = req.params.courseId
    const course = store.getCourse(courseId)
    if (!course) return res.status(404).json({ error: 'Course not found' })
    const who = activePrincipal(req, courseId)
    if (!who) return res.status(401).json({ error: 'Sign in to this course to save a passkey.' })
    try {
      const { expectedOrigin, expectedRpId } = rpForRequest(req)
      const existing = store.listPasskeys({ courseId, principalType: who.principalType, principalId: who.principalId })
      if (existing.length >= MAX_PASSKEYS_PER_PRINCIPAL) {
        return res.status(409).json({ error: `Passkey limit reached (maximum ${MAX_PASSKEYS_PER_PRINCIPAL} active passkeys per account)` })
      }
      const challenge = generateWebAuthnChallenge()
      const userHandle = deterministicUserHandle({
        deployment: req.app?.locals?.classroomPasskeyDeployment,
        ...handleFor(who, courseId),
      })
      const createdAt = new Date().toISOString()
      const expiresAt = new Date(Date.parse(createdAt) + WEBAUTHN_CHALLENGE_TTL_MS).toISOString()
      store.createWebAuthnChallenge({
        courseId,
        kind: 'register',
        challenge,
        principalType: who.principalType,
        principalId: who.principalId,
        expectedOrigin,
        expectedRpId,
        createdAt,
        expiresAt,
      })
      const excludeCredentials = existing
        .filter(item => item.rpId === expectedRpId)
        .map(item => ({
          id: item.credentialId,
          type: 'public-key',
          ...(item.transports.length ? { transports: item.transports } : {}),
        }))
      return res.json({
        challenge,
        rp: { id: expectedRpId, name: course.title || `Classroom (${courseId})` },
        user: { id: userHandle, name: who.userName, displayName: who.displayName },
        pubKeyCredParams: WEBAUTHN_ALGORITHMS.map(alg => ({ type: 'public-key', alg })),
        timeout: 60000,
        attestation: 'none',
        authenticatorSelection: {
          residentKey: 'preferred',
          requireResidentKey: false,
          userVerification: 'preferred',
        },
        excludeCredentials,
      })
    } catch (error) {
      return handleWebAuthnError(res, error)
    }
  })

  router.post('/courses/:courseId/passkeys/register/verify', (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const courseId = req.params.courseId
    if (!store.getCourse(courseId)) return res.status(404).json({ error: 'Course not found' })
    const who = activePrincipal(req, courseId)
    if (!who) return res.status(401).json({ error: 'Sign in to this course to save a passkey.' })
    try {
      const { expectedOrigin, expectedRpId } = rpForRequest(req)
      const challenge = extractChallengeFromBody(req.body)
      const consumed = store.consumeWebAuthnChallenge({
        courseId,
        kind: 'register',
        challenge,
        principalType: who.principalType,
        principalId: who.principalId,
      })
      if (consumed.status === 'invalid') return res.status(400).json({ error: 'Passkey registration challenge is invalid' })
      if (consumed.status === 'used') return res.status(409).json({ error: 'This passkey registration request has already been used; try again.' })
      if (consumed.status === 'expired') return res.status(410).json({ error: 'This passkey registration request expired; try again.' })
      if (consumed.challenge.expectedOrigin !== expectedOrigin || consumed.challenge.expectedRpId !== expectedRpId) {
        return res.status(403).json({ error: 'Passkey registration origin does not match the issued challenge' })
      }

      const verified = verifyRegistrationResponse({
        credential: req.body?.credential,
        expectedChallenge: consumed.challenge.challenge,
        expectedOrigin,
        expectedRpId,
      })
      const userHandle = deterministicUserHandle({
        deployment: req.app?.locals?.classroomPasskeyDeployment,
        ...handleFor(who, courseId),
      })
      const saved = store.savePasskey({
        courseId,
        principalType: who.principalType,
        principalId: who.principalId,
        userHandle,
        credentialId: verified.credentialId,
        rpId: expectedRpId,
        publicKeyJwk: verified.publicKeyJwk,
        alg: verified.alg,
        signCount: verified.signCount,
        transports: verified.transports,
        label: req.body?.label || 'Passkey',
        maxPerPrincipal: MAX_PASSKEYS_PER_PRINCIPAL,
      })
      return res.status(201).json({
        passkey: {
          id: saved.id,
          label: saved.label,
          rpId: saved.rpId,
          transports: saved.transports,
          createdAt: saved.createdAt,
          lastUsedAt: saved.lastUsedAt,
        },
      })
    } catch (error) {
      return handleWebAuthnError(res, error)
    }
  })

  router.delete('/courses/:courseId/passkeys/:passkeyId', (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const origin = req.headers.origin
    if (origin) {
      const allowedOrigins = [...new Set([requestOrigin(req), ...approvedReaderOrigins(req)])]
      if (!allowedOrigins.includes(origin)) {
        return res.status(403).json({ error: 'This origin cannot modify Classroom passkeys' })
      }
    }
    const courseId = req.params.courseId
    const who = activePrincipal(req, courseId)
    if (!who) return res.status(401).json({ error: 'Sign in to this course to manage your passkeys.' })
    const revoked = store.revokePasskey({
      id: req.params.passkeyId,
      courseId,
      principalType: who.principalType,
      principalId: who.principalId,
    })
    if (!revoked) return res.status(404).json({ error: 'Passkey not found' })
    return res.json({ revoked: true })
  })
}
