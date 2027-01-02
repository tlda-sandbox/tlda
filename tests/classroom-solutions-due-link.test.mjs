import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { zipSync, strToU8 } from 'fflate'
import { WebSocketServer } from 'ws'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { MISSING_SOLUTION_RECIPIENT } from '../server/lib/classroom-missing-solution-alert.mjs'

const execFileAsync = promisify(execFile)
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'tlda.mjs')
const BEARER = 'classroom-solutions-test-bearer'
const PAST = '2026-01-21T23:59:00-05:00'
const FUTURE = '2999-01-21T23:59:00-05:00'

async function startMockFleetServer(t) {
  const received = []
  const server = createServer((_req, res) => { res.statusCode = 404; res.end() })
  const wss = new WebSocketServer({ server, path: '/ws/fleet' })
  wss.on('connection', (ws, req) => {
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString())
      received.push({ frame, authorization: req.headers.authorization || null })
      ws.send(JSON.stringify({ id: frame.id, result: { ok: true, id: received.length } }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { wss.close(); server.close(resolve) }))
  return { url: `http://127.0.0.1:${server.address().port}`, received }
}

async function startClassServer(t, { dataDir, filesDir, fleetUrl = null, fleetToken = null, now = () => Date.now() }) {
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(filesDir, { recursive: true })
  const prevRw = process.env.TLDA_TOKEN_RW
  process.env.TLDA_TOKEN_RW = BEARER
  const backend = createClassroomBackend({
    database: join(dataDir, 'classroom.db'),
    filesRoot: filesDir,
    roomsRoot: join(dataDir, 'rooms'),
    clientLogFile: join(dataDir, 'client.log'),
    fleetUrl,
    fleetToken,
    now,
    missingSolutionCheckIntervalMs: 60 * 60 * 1000,
  })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await backend.close()
    if (prevRw === undefined) delete process.env.TLDA_TOKEN_RW
    else process.env.TLDA_TOKEN_RW = prevRw
  })
  const baseUrl = `http://127.0.0.1:${backend.server.address().port}`
  return { backend, baseUrl }
}

function seedCourse(store) {
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Prof' })
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Prof', universityLogin: 'prof', token: 'tok-prof' })
  store.registerStudent({ courseId: 'qtm285', preferredName: 'Ada', universityLogin: 'ada', enrollmentToken: 'tok-ada' })
  store.registerStudent({ courseId: 'qtm285', preferredName: 'Bo', universityLogin: 'bo', enrollmentToken: 'tok-bo' })
  store.upsertAssignment({ id: 'hw-due', courseId: 'qtm285', title: 'Homework 0', dueAt: PAST })
  store.upsertAssignment({ id: 'hw-future', courseId: 'qtm285', title: 'Homework 1', dueAt: FUTURE })
  store.upsertAssignment({ id: 'hw-missing', courseId: 'qtm285', title: 'Homework Missing', dueAt: PAST })
  // Only Ada handed in hw-due and hw-future; Bo did not hand in either.
  store.submit({ assignmentId: 'hw-due', studentId: 'qtm285:ada', contentRef: 'submission-hw-due-qtm285:ada' })
  store.submit({ assignmentId: 'hw-future', studentId: 'qtm285:ada', contentRef: 'submission-hw-future-qtm285:ada' })
}

test('tlda classroom attach places a private solution page on the class server and opens it to both handed-in and unsubmitted students once due', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-sol-e2e-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const filesDir = join(root, 'private-files')
  const { backend, baseUrl } = await startClassServer(t, { dataDir, filesDir })
  seedCourse(backend.store)

  // Before attaching anything: instructor list reports solutionsReady: false; students see no solutions.
  const beforeInstructor = await fetch(`${baseUrl}/api/classroom/courses/qtm285/status`, {
    headers: { 'x-tlda-student-token': 'tok-prof' },
  }).then(r => r.json())
  assert.equal(beforeInstructor.assignments.find(a => a.id === 'hw-due').solutionsReady, false)
  assert.equal(beforeInstructor.assignments.find(a => a.id === 'hw-future').solutionsReady, false)

  for (const tok of ['tok-ada', 'tok-bo']) {
    const status = await fetch(`${baseUrl}/api/classroom/courses/qtm285/status`, {
      headers: { 'x-tlda-student-token': tok },
    }).then(r => r.json())
    assert.equal(status.assignments.find(a => a.id === 'hw-due').solutionsReady, false)
    assert.equal(status.assignments.find(a => a.id === 'hw-due').solutionsDocKey, null)
    assert.equal(status.assignments.find(a => a.id === 'hw-future').solutionsReady, false)
  }

  // Create a local rendered HTML solution with a CSS stylesheet and image dependency.
  const localDir = join(root, 'local-solutions')
  mkdirSync(join(localDir, 'assets'), { recursive: true })
  writeFileSync(join(localDir, 'assets', 'style.css'), 'body { color: #123; }\n')
  writeFileSync(join(localDir, 'assets', 'plot.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  const hwDueHtml = join(localDir, 'hw0-solutions.html')
  writeFileSync(hwDueHtml, `<!doctype html><html><head><title>HW 0 Solutions</title><link rel="stylesheet" href="assets/style.css"></head><body><h1>Solutions</h1><img src="assets/plot.png"></body></html>`)
  const hwFutureHtml = join(localDir, 'hw1-solutions.html')
  writeFileSync(hwFutureHtml, `<!doctype html><html><head><title>HW 1 Solutions</title></head><body><h1>Future Solutions</h1></body></html>`)

  // 1. Attach hw-due via CLI `--file` with bearer token (used to return 404 "Not found" on class server).
  const cliEnv = { ...process.env, TLDA_TOKEN: BEARER }
  const { stdout: dueOut } = await execFileAsync(process.execPath, [
    CLI, 'classroom', 'attach',
    '--server', baseUrl,
    '--course', 'qtm285',
    '--assignment', 'hw-due',
    '--file', hwDueHtml,
  ], { env: cliEnv })
  assert.match(dueOut, /solutions-hw-due\s*\/\s*hw0-solutions\.html/)

  // 2. Attach hw-future via CLI `--file` using an instructor token file (no bearer needed).
  const tokFile = join(root, 'instructor.token')
  writeFileSync(tokFile, 'tok-prof\n')
  const { stdout: futureOut } = await execFileAsync(process.execPath, [
    CLI, 'classroom', 'attach',
    '--server', baseUrl,
    '--course', 'qtm285',
    '--assignment', 'hw-future',
    '--file', hwFutureHtml,
    '--instructor-token-file', tokFile,
  ], { env: { ...process.env, TLDA_TOKEN: '' } })
  assert.match(futureOut, /solutions-hw-future\s*\/\s*hw1-solutions\.html/)

  // Files live strictly inside the class server's private filesDir, one folder per homework.
  assert.equal(existsSync(join(filesDir, 'solutions-hw-due', 'output', 'hw0-solutions.html')), true)
  assert.equal(existsSync(join(filesDir, 'solutions-hw-due', 'output', 'assets', 'style.css')), true)
  assert.equal(existsSync(join(filesDir, 'solutions-hw-due', 'output', 'assets', 'plot.png')), true)
  assert.equal(existsSync(join(filesDir, 'solutions-hw-due', 'output', 'page-info.json')), true)
  assert.equal(existsSync(join(filesDir, 'solutions-hw-due', 'output', 'document-manifest.json')), true)
  assert.equal(existsSync(join(filesDir, 'solutions-hw-future', 'output', 'hw1-solutions.html')), true)

  // Auth & source-leak guards on the attach endpoint:
  const unauthRes = await fetch(`${baseUrl}/api/classroom/courses/qtm285/assignments/hw-due/solutions`, {
    method: 'POST',
    headers: { 'content-type': 'application/zip' },
    body: Buffer.from(zipSync({ 'sol.html': strToU8('<h1>ok</h1>') })),
  })
  assert.equal(unauthRes.status, 401)

  const studentRes = await fetch(`${baseUrl}/api/classroom/courses/qtm285/assignments/hw-due/solutions`, {
    method: 'POST',
    headers: { 'content-type': 'application/zip', 'x-tlda-student-token': 'tok-ada' },
    body: Buffer.from(zipSync({ 'sol.html': strToU8('<h1>ok</h1>') })),
  })
  assert.equal(studentRes.status, 403)

  const sourceLeakRes = await fetch(`${baseUrl}/api/classroom/courses/qtm285/assignments/hw-due/solutions`, {
    method: 'POST',
    headers: { 'content-type': 'application/zip', authorization: `Bearer ${BEARER}` },
    body: Buffer.from(zipSync({
      'sol.html': strToU8('<h1>ok</h1>'),
      'sol.qmd': strToU8('---\ntitle: secret\n---'),
    })),
  })
  assert.equal(sourceLeakRes.status, 400)
  assert.match((await sourceLeakRes.json()).error, /authored source/i)

  // Instructor status honestly reports solutionsReady: true for attached pages and false for missing ones.
  const afterInstructor = await fetch(`${baseUrl}/api/classroom/courses/qtm285/status`, {
    headers: { 'x-tlda-student-token': 'tok-prof' },
  }).then(r => r.json())
  assert.equal(afterInstructor.assignments.find(a => a.id === 'hw-due').solutionsReady, true)
  assert.equal(afterInstructor.assignments.find(a => a.id === 'hw-future').solutionsReady, true)
  assert.equal(afterInstructor.assignments.find(a => a.id === 'hw-missing').solutionsReady, false)

  // Both Ada (handed in) and Bo (NOT handed in) see hw-due solutions and CANNOT see hw-future solutions.
  for (const [label, tok] of [['handed-in Ada', 'tok-ada'], ['not-handed-in Bo', 'tok-bo']]) {
    const status = await fetch(`${baseUrl}/api/classroom/courses/qtm285/status`, {
      headers: { 'x-tlda-student-token': tok },
    }).then(r => r.json())

    const due = status.assignments.find(a => a.id === 'hw-due')
    assert.equal(due.solutionsReady, true, `${label}: due homework with page must be solutionsReady`)
    assert.equal(due.solutionsDocKey, 'solutions-hw-due', `${label}: due homework exposes solutionsDocKey`)
    assert.equal(due.bookPageFile, 'hw0-solutions.html')

    const future = status.assignments.find(a => a.id === 'hw-future')
    assert.equal(future.solutionsReady, false, `${label}: future homework must stay hidden`)
    assert.equal(future.solutionsDocKey, undefined, `${label}: future homework must withhold solutionsDocKey`)
    assert.equal(future.solutionsLocked, true)

    const missing = status.assignments.find(a => a.id === 'hw-missing')
    assert.equal(missing.solutionsReady, false, `${label}: due homework without page stays hidden`)

    // Document routes: 200 for due solution + assets + metadata; 403 for future solution.
    const duePageRes = await fetch(`${baseUrl}/docs/solutions-hw-due/hw0-solutions.html`, {
      headers: { 'x-tlda-student-token': tok },
    })
    assert.equal(duePageRes.status, 200, `${label}: can read due solution HTML`)
    assert.match(await duePageRes.text(), /HW 0 Solutions/)

    const dueCssRes = await fetch(`${baseUrl}/docs/solutions-hw-due/assets/style.css`, {
      headers: { 'x-tlda-student-token': tok },
    })
    assert.equal(dueCssRes.status, 200, `${label}: can read due solution CSS dependency`)

    const dueInfoRes = await fetch(`${baseUrl}/docs/solutions-hw-due/page-info.json`, {
      headers: { 'x-tlda-student-token': tok },
    })
    assert.equal(dueInfoRes.status, 200)
    const dueInfo = await dueInfoRes.json()
    assert.equal(dueInfo[0].file, 'hw0-solutions.html')
    assert.equal(dueInfo[0].variant, 'solutions')

    const dueManifestRes = await fetch(`${baseUrl}/docs/solutions-hw-due/document-manifest.json`, {
      headers: { 'x-tlda-student-token': tok },
    })
    assert.equal(dueManifestRes.status, 200)
    const dueManifest = await dueManifestRes.json()
    assert.equal(dueManifest.source.format, 'html')
    assert.equal(dueManifest.source.renderer, 'identity')

    const futurePageRes = await fetch(`${baseUrl}/docs/solutions-hw-future/hw1-solutions.html`, {
      headers: { 'x-tlda-student-token': tok },
    })
    assert.equal(futurePageRes.status, 403, `${label}: cannot read future solution before due date`)
  }

  // Also test attaching an existing folder already placed in filesDir via `--solutions`.
  mkdirSync(join(filesDir, 'manual-sol', 'output'), { recursive: true })
  writeFileSync(join(filesDir, 'manual-sol', 'output', 'manual.html'), '<!doctype html><html><body>Manual</body></html>')
  const { stdout: manualOut } = await execFileAsync(process.execPath, [
    CLI, 'classroom', 'attach',
    '--server', baseUrl,
    '--course', 'qtm285',
    '--assignment', 'hw-missing',
    '--solutions', 'manual-sol',
  ], { env: cliEnv })
  assert.match(manualOut, /manual-sol\s*\/\s*manual\.html/)
  const manualRes = await fetch(`${baseUrl}/docs/manual-sol/manual.html`, {
    headers: { 'x-tlda-student-token': 'tok-bo' },
  })
  assert.equal(manualRes.status, 200)
  assert.match(await manualRes.text(), /Manual/)

  // If the file on disk is removed, solutionsReady honestly flips back to false without a stale registry.
  rmSync(join(filesDir, 'manual-sol', 'output', 'manual.html'))
  const afterRemove = await fetch(`${baseUrl}/api/classroom/courses/qtm285/status`, {
    headers: { 'x-tlda-student-token': 'tok-prof' },
  }).then(r => r.json())
  assert.equal(afterRemove.assignments.find(a => a.id === 'hw-missing').solutionsReady, false)
  const boAfterRemove = await fetch(`${baseUrl}/api/classroom/courses/qtm285/status`, {
    headers: { 'x-tlda-student-token': 'tok-bo' },
  }).then(r => r.json())
  assert.equal(boAfterRemove.assignments.find(a => a.id === 'hw-missing').solutionsReady, false)
})

test('due homework without a solution page sends exactly one fleet alert to class-main-opus, deduplicated across polls and restarts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-sol-alert-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const filesDir = join(root, 'private-files')
  const fleet = await startMockFleetServer(t)

  // First boot: seed one due-with-page, one due-without-page, and one future-without-page.
  const first = await startClassServer(t, { dataDir, filesDir, fleetUrl: fleet.url, fleetToken: 'fleet-tok' })
  seedCourse(first.backend.store)
  // Place solution for hw-due so ONLY hw-missing is due without a page.
  await first.backend.files.placeSolutionArchive(
    'solutions-hw-due',
    Buffer.from(zipSync({ 'hw0.html': strToU8('<!doctype html><html><body>HW 0</body></html>') })),
    { title: 'Homework 0' },
  )
  first.backend.store.upsertAssignment({
    ...first.backend.store.getAssignment('hw-due'),
    solutionsDocKey: 'solutions-hw-due',
    bookPageFile: 'hw0.html',
  })

  // Trigger check + repeated polls from students and instructor.
  await first.backend.checkMissingSolutions()
  await first.backend.checkMissingSolutions()
  for (const tok of ['tok-prof', 'tok-ada', 'tok-bo']) {
    const res = await fetch(`${first.baseUrl}/api/classroom/courses/qtm285/status`, {
      headers: { 'x-tlda-student-token': tok },
    })
    assert.equal(res.status, 200)
  }
  await new Promise(resolve => setTimeout(resolve, 50))

  assert.equal(fleet.received.length, 1, 'expected exactly one alert for hw-missing')
  const [{ frame, authorization }] = fleet.received
  assert.equal(authorization, 'Bearer fleet-tok')
  assert.equal(frame.type, 'chat')
  assert.equal(frame.to, MISSING_SOLUTION_RECIPIENT)
  assert.equal(frame.to, 'fleet:cb0ec7c2')
  assert.equal(frame.metadata.type, 'classroom_missing_solution')
  assert.equal(frame.metadata.courseId, 'qtm285')
  assert.equal(frame.metadata.assignmentId, 'hw-missing')
  assert.match(frame.message, /Homework Missing/)
  assert.match(frame.message, /hw-missing/)

  // Restart a brand-new backend against the same SQLite DB & filesDir: must NOT re-send the alert!
  const second = await startClassServer(t, { dataDir, filesDir, fleetUrl: fleet.url, fleetToken: 'fleet-tok' })
  await second.backend.checkMissingSolutions()
  await fetch(`${second.baseUrl}/api/classroom/courses/qtm285/status`, {
    headers: { 'x-tlda-student-token': 'tok-ada' },
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(fleet.received.length, 1, 'restart and further polls must not duplicate the missing-solution alert')
})
