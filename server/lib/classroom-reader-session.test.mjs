import test from 'node:test'
import assert from 'node:assert/strict'
import { ClassroomStore, hashEnrollmentToken } from './classroom-store.mjs'
import { classroomPrincipal, requireClassroomDocumentAccess } from '../routes/classroom.mjs'
import { CLASSROOM_SESSION_MS, EMBEDDED_CLASSROOM_COOKIE, classroomReaderCors, classroomSocketOriginAllowed,
  installClassroomAccountRoutes, installClassroomReaderSessionRoutes, validatedReaderReturn } from './classroom-reader-session.mjs'

const reader = 'https://reader.example.test/course/'
function storeFor(t) {
  const store = new ClassroomStore(':memory:')
  t.after(() => store.db.close())
  store.upsertCourse({ id: 'course', title: 'Course', preferredName: 'Teacher' })
  store.upsertCourse({ id: 'other', title: 'Other', preferredName: 'Other teacher' })
  const instructor = store.registerInstructor({ courseId: 'course', displayName: 'Teacher', universityLogin: 'teacher', token: 'primary' })
  store.upsertStudent({ id: 'student', courseId: 'course', displayName: 'Student', enrollmentToken: 'student-token', layerScope: 'common' })
  store.upsertStudent({ id: 'peer', courseId: 'course', displayName: 'Peer', enrollmentToken: 'peer-token', layerScope: 'common' })
  store.createInstructorBrowserSession({ instructorId: instructor.id, sessionToken: 'first-party' })
  store.createInstructorBrowserSession({ instructorId: instructor.id, sessionToken: 'embedded' })
  return { store, instructor }
}
function req(headers = {}) {
  return { method: 'GET', protocol: 'https', headers: { host: 'backend.example.test', ...headers },
    query: {}, params: { courseId: 'course' }, app: { locals: { classroomReaderUrls: [reader] } } }
}
function response() {
  return { code: 200, headers: {}, varied: [], status(n) { this.code = n; return this },
    set(k, v) { this.headers[k] = v; return this }, append(k, v) { (this.headers[k] ||= []).push(v); return this },
    vary(k) { this.varied.push(k); return this }, type() { return this }, json(v) { this.body = v; return this }, send(v) { this.body = v; return this },
    redirect(n, v) { this.code = n; this.location = v; return this }, sendStatus(n) { this.code = n; return this } }
}

test('switching browser accounts replaces the active cookie and sign-out forgets only the selected account', t => {
  const { store, instructor } = storeFor(t)
  const routes = new Map()
  installClassroomAccountRoutes({ get: (_, f) => routes.set('GET', f), post: (_, f) => routes.set('POST', f) }, { store })
  const classroomCookie = 'tlda_classroom_token'
  const cookies = new Map([[classroomCookie, 'first-party'], [EMBEDDED_CLASSROOM_COOKIE, 'embedded']])
  const call = (method, body, origin = 'https://backend.example.test') => {
    const request = req({ origin, cookie: [...cookies].map(pair => pair.join('=')).join('; ') })
    request.method = method
    request.body = body
    const res = response()
    routes.get(method)(request, res)
    for (const setCookie of res.headers['Set-Cookie'] || []) {
      const [pair] = setCookie.split(';')
      const [name, value] = pair.split('=')
      if (setCookie.includes('Max-Age=0')) cookies.delete(name)
      else cookies.set(name, value)
    }
    return res
  }
  const principal = origin => classroomPrincipal(req({ origin,
    cookie: [...cookies].filter(([name]) => [classroomCookie, EMBEDDED_CLASSROOM_COOKIE].includes(name)).map(pair => pair.join('=')).join('; '),
  }), store)
  const switchToStudent = { action: 'switch', token: 'student-token' }
  const instructorId = `instructor:${instructor.id}`
  assert.equal(call('POST', switchToStudent, 'https://unapproved.example.test').code, 403)
  assert.equal(principal().instructorId, instructor.id)
  assert.equal(call('POST', { ...switchToStudent, id: 'student:peer' }).code, 401)
  assert.deepEqual(call('POST', switchToStudent).body, { account: { id: 'student:student', displayName: 'Student' } })
  assert.equal(cookies.has(EMBEDDED_CLASSROOM_COOKIE), false)
  assert.equal(principal().studentId, 'student')
  assert.equal(call('POST', { action: 'switch', token: 'peer-token' }).code, 200)
  assert.equal(principal().studentId, 'peer')
  assert.deepEqual(new Set(call('GET').body.accounts.map(account => account.id)), new Set([instructorId, 'student:student', 'student:peer']))
  assert.equal(call('POST', { action: 'switch', id: 'student:student' }).code, 200)
  assert.equal(principal().studentId, 'student')
  assert.equal(call('POST', { action: 'sign-out', id: 'student:student' }).code, 200)
  assert.equal(principal(), null)
  assert.deepEqual(new Set(call('GET').body.accounts.map(account => account.id)), new Set([instructorId, 'student:peer']))
  assert.equal(call('POST', { action: 'switch', id: instructorId }).code, 200)
  assert.equal(principal().instructorId, instructor.id)
  assert.equal(principal(new URL(reader).origin).instructorId, instructor.id)
  assert.equal(cookies.get(EMBEDDED_CLASSROOM_COOKIE), 'embedded')
  assert.equal(call('POST', { action: 'sign-out', id: instructorId }).code, 200)
  assert.equal(principal(new URL(reader).origin), null)
  assert.deepEqual(call('GET').body.accounts, [{ id: 'student:peer', displayName: 'Peer' }])
})

test('student header survives an older embedded instructor; stale embedded does not override first-party', t => {
  const { store } = storeFor(t)
  const cookie = `tlda_classroom_token=first-party; ${EMBEDDED_CLASSROOM_COOKIE}=embedded`
  assert.equal(classroomPrincipal(req({ cookie, origin: new URL(reader).origin, 'x-tlda-student-token': 'student-token' }), store).studentId, 'student')
  assert.equal(classroomPrincipal(req({ cookie, origin: 'https://backend.example.test' }), store).instructorId, 'course:teacher')
  for (const stale of ['revoked', 'expired']) {
    const token = stale
    store.createInstructorBrowserSession({ instructorId: 'course:teacher', sessionToken: token,
      createdAt: stale === 'expired' ? new Date(Date.now() - CLASSROOM_SESSION_MS - 10000).toISOString() : new Date().toISOString() })
    if (stale === 'revoked') store.db.prepare('UPDATE instructor_browser_sessions SET revoked_at=? WHERE session_token_hash=?').run('now', hashEnrollmentToken(token))
    const request = req({ cookie: `tlda_classroom_token=first-party; ${EMBEDDED_CLASSROOM_COOKIE}=${token}`, origin: 'https://backend.example.test' })
    assert.equal(classroomPrincipal(request, store).instructorId, 'course:teacher')
  }
})

test('embedded session is accepted only on the configured reader transport, not an arbitrary/backend Origin', t => {
  const { store } = storeFor(t)
  const cookie = `${EMBEDDED_CLASSROOM_COOKIE}=embedded`
  assert.equal(classroomPrincipal(req({ cookie, origin: new URL(reader).origin }), store).role, 'instructor')
  assert.equal(classroomPrincipal(req({ cookie, origin: 'https://attacker.example.test' }), store), null)
  assert.equal(classroomPrincipal(req({ cookie, origin: 'https://backend.example.test' }), store), null)
  const iframe = req({ cookie, referer: reader, 'sec-fetch-dest': 'iframe' })
  assert.equal(classroomPrincipal(iframe, store).role, 'instructor')
})

test('confirmation GET does not consume; POST is course/Origin bound, atomic and replay refuses', t => {
  const { store, instructor } = storeFor(t)
  store.createInstructorBrowserHandoff({ instructorId: instructor.id, courseId: 'course', instructorToken: 'primary', transferCode: 'code', expiresAt: new Date(Date.now() + 60000).toISOString() })
  const routes = new Map(), router = { get: (p, f) => routes.set(`GET ${p}`, f), post: (p, f) => routes.set(`POST ${p}`, f) }
  installClassroomReaderSessionRoutes(router, { store, bases: [reader] })
  const path = '/courses/:courseId/instructor-handoff/confirm'
  const returnTo = `${reader}app.html?course=course&classroomLogin=instructor`
  const request = req({ origin: 'https://backend.example.test' })
  request.query = { code: 'code', returnTo }
  const get = response(); routes.get(`GET ${path}`)(request, get)
  assert.equal(get.code, 200)
  assert.equal(get.headers['Referrer-Policy'], 'same-origin')
  assert.equal(get.headers['Cache-Control'], 'private, no-store')
  assert.equal(get.headers['Content-Security-Policy'], `frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${reader}app.html`)
  assert.equal(store.db.prepare('SELECT redeemed_at FROM instructor_browser_handoffs').get().redeemed_at, null)
  request.method = 'POST'; request.body = { code: 'code', returnTo }
  request.headers.origin = 'https://attacker.example.test'
  const denied = response(); routes.get(`POST ${path}`)(request, denied); assert.equal(denied.code, 403)
  request.headers.origin = 'null'
  const nullOrigin = response(); routes.get(`POST ${path}`)(request, nullOrigin); assert.equal(nullOrigin.code, 403)
  request.headers.origin = 'https://backend.example.test'
  const post = response(); routes.get(`POST ${path}`)(request, post)
  assert.equal(post.code, 303); assert.equal(post.location, `${returnTo}&classroomSession=1`)
  assert.equal(post.headers['Referrer-Policy'], 'no-referrer')
  assert.equal(post.headers['Set-Cookie'].length, 4)
  assert.match(post.headers['Set-Cookie'][1], /HttpOnly; Secure; SameSite=None; Path=\//)
  assert.ok(store.instructorForToken('first-party'))
  const replay = response(); routes.get(`POST ${path}`)(request, replay); assert.equal(replay.code, 409)
  assert.equal(replay.headers['Set-Cookie'], undefined)
  assert.throws(() => validatedReaderReturn('https://attacker.example.test/app.html', [reader]))
  assert.throws(() => validatedReaderReturn(`${reader}app.html?classroomToken=secret`, [reader]))
  assert.equal(validatedReaderReturn(`${returnTo}&marking=1`, [reader]), `${returnTo}&marking=1`)
  assert.throws(() => validatedReaderReturn(`${returnTo}&marking=0`, [reader]))
  const identity = response(); request.query = { course: 'other' }; request.headers.cookie = `${EMBEDDED_CLASSROOM_COOKIE}=embedded`
  routes.get('GET /identity-session')(request, identity); assert.equal(identity.code, 401)
  request.query = { parentOrigin: new URL(reader).origin, course: 'course' }
  const frame = response(); routes.get('GET /identity-frame')(request, frame)
  assert.equal(frame.headers['Referrer-Policy'], 'no-referrer')
  assert.equal(frame.headers['Content-Security-Policy'], `frame-ancestors ${new URL(reader).origin}; base-uri 'none'; form-action 'self'`)
})

test('dual-session creation rolls back if either insert fails', t => {
  const { store, instructor } = storeFor(t)
  store.createInstructorBrowserHandoff({ instructorId: instructor.id, courseId: 'course', instructorToken: 'primary', transferCode: 'atomic', expiresAt: new Date(Date.now() + 60000).toISOString() })
  assert.throws(() => store.redeemInstructorBrowserHandoff({ courseId: 'course', transferCode: 'atomic', sessionToken: 'new', embeddedSessionToken: 'embedded' }))
  assert.equal(store.instructorForToken('new'), null)
  assert.equal(store.db.prepare('SELECT redeemed_at FROM instructor_browser_handoffs').get().redeemed_at, null)
})

test('credentialed CORS is exact and cookie writes/socket origins are independently checked', () => {
  const middleware = classroomReaderCors([reader])
  const request = req({ origin: new URL(reader).origin, cookie: `${EMBEDDED_CLASSROOM_COOKIE}=embedded` })
  request.method = 'POST'
  const ok = response(); let next = false; middleware(request, ok, () => { next = true })
  assert.ok(next); assert.equal(ok.headers['Access-Control-Allow-Credentials'], 'true')
  request.headers.origin = 'https://attacker.example.test'
  const denied = response(); middleware(request, denied, () => assert.fail('unapproved cookie write passed'))
  assert.equal(denied.code, 403); assert.equal(denied.headers['Access-Control-Allow-Credentials'], undefined)
  assert.equal(classroomSocketOriginAllowed(request), false)
  request.headers.origin = 'null'
  const nullOrigin = response(); middleware(request, nullOrigin, () => assert.fail('null-Origin cookie write passed'))
  assert.equal(nullOrigin.code, 403)
  request.headers.origin = 'https://backend.example.test'
  const sameOrigin = response(); let sameOriginNext = false; middleware(request, sameOrigin, () => { sameOriginNext = true })
  assert.ok(sameOriginNext)
  request.headers.origin = new URL(reader).origin; assert.equal(classroomSocketOriginAllowed(request), true)

  // Private Network Access preflight and GET from approved reader origin (e.g. qtm285.github.io -> pic Tailscale IP)
  const pnaPreflight = req({
    origin: 'https://qtm285.github.io',
    'access-control-request-private-network': 'true',
  })
  pnaPreflight.method = 'OPTIONS'
  const pnaCors = classroomReaderCors(['https://qtm285.github.io/'])
  const preflightRes = response()
  pnaCors(pnaPreflight, preflightRes, () => assert.fail('OPTIONS must terminate'))
  assert.equal(preflightRes.code, 204)
  assert.equal(preflightRes.headers['Access-Control-Allow-Origin'], 'https://qtm285.github.io')
  assert.equal(preflightRes.headers['Access-Control-Allow-Credentials'], 'true')
  assert.equal(preflightRes.headers['Access-Control-Allow-Private-Network'], 'true')
  assert.ok(preflightRes.varied.includes('Origin'))
  assert.ok(preflightRes.varied.includes('Access-Control-Request-Private-Network'))

  // Counterfactual: unapproved origin never receives Access-Control-Allow-Private-Network
  const unapprovedPna = req({
    origin: 'https://attacker.example.test',
    'access-control-request-private-network': 'true',
  })
  unapprovedPna.method = 'OPTIONS'
  const unapprovedRes = response()
  pnaCors(unapprovedPna, unapprovedRes, () => {})
  assert.equal(unapprovedRes.headers['Access-Control-Allow-Private-Network'], undefined)
})

test('denied configured HTML reader receives a 403 capture error; other callers retain JSON', () => {
  const request = req({ referer: `${reader}app.html`, 'sec-fetch-dest': 'iframe' })
  request.originalUrl = '/docs/submitted-control/homework.html?_tldaShape=shape:control'
  request.params.name = 'submitted-control'
  request.app.locals.classroomStore = { documentAccess: () => ({ restricted: true, allowed: false, submission: true }) }
  request.app.locals.resolveClassroomPrincipal = () => null
  const denied = response()
  requireClassroomDocumentAccess(request, denied, () => assert.fail('denied page admitted'))
  assert.equal(denied.code, 403)
  assert.equal(denied.headers['Cache-Control'], 'private, no-store')
  assert.match(denied.headers['Content-Security-Policy'], /^frame-ancestors https:\/\/reader.example.test;/)
  assert.match(denied.body, /HTTP 403 from the classroom document access check, observed \d{4}-\d\d-\d\dT/)
  assert.match(denied.body, /A submitted assignment is readable by the student who handed it in and by an instructor/)
  assert.match(denied.body, /tlda-private-page-captured/)
  for (const change of [
    () => { request.headers.referer = 'https://attacker.example.test/app.html' },
    () => { request.headers.referer = reader; request.headers['sec-fetch-dest'] = 'document' },
    () => { request.headers['sec-fetch-dest'] = 'iframe'; request.originalUrl = '/docs/submitted-control/figure.svg' },
  ]) {
    change()
    const ordinary = response()
    requireClassroomDocumentAccess(request, ordinary, () => assert.fail('denied request admitted'))
    assert.equal(ordinary.code, 403)
    assert.equal(typeof ordinary.body.error, 'string')
  }
  request.app.locals.classroomStore.documentAccess = () => ({ restricted: true, allowed: true })
  let admitted = false
  const allowed = response()
  requireClassroomDocumentAccess(request, allowed, () => { admitted = true })
  assert.equal(admitted, true)
  assert.equal(allowed.body, undefined)
})

test('cross-origin approved reader embedded cookies include Partitioned and clearing expires both variants', async () => {
  const { setClassroomCookie } = await import('./classroom-reader-session.mjs')
  const crossRes = response()
  setClassroomCookie(req({ origin: new URL(reader).origin }), crossRes, EMBEDDED_CLASSROOM_COOKIE, 'embedded-tok', { embedded: true })
  assert.equal(crossRes.headers['Set-Cookie'].length, 1)
  assert.match(crossRes.headers['Set-Cookie'][0], /HttpOnly; Secure; SameSite=None; Path=\/; Max-Age=\d+; Partitioned$/)

  const clearRes = response()
  setClassroomCookie(req({ origin: new URL(reader).origin }), clearRes, EMBEDDED_CLASSROOM_COOKIE, null, { embedded: true })
  assert.equal(clearRes.headers['Set-Cookie'].length, 2)
  assert.match(clearRes.headers['Set-Cookie'][0], /Max-Age=0; Partitioned$/)
  assert.doesNotMatch(clearRes.headers['Set-Cookie'][1], /Partitioned/)

  const firstPartyRes = response()
  setClassroomCookie(req({ origin: 'https://backend.example.test' }), firstPartyRes, EMBEDDED_CLASSROOM_COOKIE, 'embedded-tok', { embedded: true })
  assert.equal(firstPartyRes.headers['Set-Cookie'].length, 1)
  assert.doesNotMatch(firstPartyRes.headers['Set-Cookie'][0], /Partitioned/)
})
