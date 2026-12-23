import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initAuth, resolveIdentity } from '../lib/auth.mjs'
import { rebuildMissingArtifacts, recoverBuildPublications } from '../lib/build-dispatch.mjs'
import { canonicalizeDocsRequest } from '../lib/classroom-doc-assets.mjs'
import { createGitHttpHandler } from '../lib/git-http.mjs'
import { privateClassroomDocs } from '../lib/private-classroom-docs.mjs'
import { PROJECT_RESTORE_REQUIRED } from '../lib/project-offload.mjs'
import {
  beginProjectSourceTransaction, closeProjectStore, createProject, initProjectStore,
  readClientSourceManifest, readProject, sourceLifecycleStore, updateClientSourceManifest, updateProject,
} from '../lib/project-store.mjs'
import projectRoutes from './projects.mjs'

test('an offloaded record keeps its identity and source rows while its contents require restore', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tlda-offloaded-project-'))
  const projects = join(root, 'projects')
  const closedName = 'closed-project'
  const closed = join(projects, closedName)
  const metadata = join(closed, 'project.json')
  const tokens = { TLDA_TOKEN_RW: 'test-operator', TLDA_TOKEN_READ: 'test-reader' }
  const previous = Object.fromEntries(Object.keys(tokens).map(key => [key, process.env[key]]))
  Object.assign(process.env, tokens)
  initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
  t.after(async () => {
    await closeProjectStore()
    initAuth({ tokenGating: false })
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  })

  await initProjectStore(projects)
  const project = createProject({ name: closedName, title: 'Closed project', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  await updateClientSourceManifest(closedName, ['main.md'])
  createProject({ name: 'online-archive' })
  await updateProject('online-archive', { archived: true })
  await closeProjectStore()
  for (const dir of ['source', 'output']) await rm(join(closed, dir), { recursive: true })
  const privateReceipt = /private-archive-receipt|(?:a1){32}|(?:b2){32}|private-drive-file|drive\.google\.com|tlda-project-v1/
  const marker = JSON.stringify({ ...project, archived: true, clientSourceManifest: ['legacy.md'],
    offloaded: {
      archiveId: 'private-archive-receipt', sha256: 'a1'.repeat(32), bytes: 42, manifestSha256: 'b2'.repeat(32),
      driveFileId: 'private-drive-file', webViewLink: 'https://drive.google.com/file/d/private-drive-file/view',
      format: 'tlda-project-v1.tar.gz',
    },
  })
  assert.match(marker, privateReceipt)
  await writeFile(metadata, marker)
  await initProjectStore(projects)
  await recoverBuildPublications()

  const app = express()
  app.use(createGitHttpHandler({ resolveIdentity, repositoryForProject: async name => (await sourceLifecycleStore(name)).gitRepository() }))
  app.use(express.json())
  app.use('/api/projects', projectRoutes)
  const classroom = {
    submissionDocumentOwner: name => name === closedName ? { studentId: 'student' } : null,
    assignmentsForHandoutDoc: () => [],
    assignmentsForSolutionBearingDoc: () => [],
    documentAccess: (_name, principal) => ({ restricted: true, allowed: principal?.studentId === 'student', submission: true }),
  }
  app.use('/docs', canonicalizeDocsRequest, (req, res, next) => {
    req.app.locals.classroomStore = classroom
    req.app.locals.resolveClassroomPrincipal = request => request.headers['x-test-reader'] === 'entitled' ? { studentId: 'student' } : null
    return privateClassroomDocs({ store: classroom, projectsDir: projects, readProject })(req, res, next)
  })
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await new Promise(resolve => server.once('listening', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const request = (path, { token, method = 'GET', body } = {}) => fetch(`${origin}/api/projects${path}`, {
    method, headers: { ...token && { authorization: `Bearer ${token}` }, ...body && { 'content-type': 'application/json' } },
    body: body && JSON.stringify(body),
  })
  const reader = { token: tokens.TLDA_TOKEN_READ }
  const operator = { token: tokens.TLDA_TOKEN_RW }
  for (const path of ['/?include=documents', '/archived']) {
    const response = await request(path, reader)
    assert.equal(response.status, 200)
    const list = (await response.json()).projects
    assert.doesNotMatch(JSON.stringify(list), privateReceipt)
    const record = list.find(item => item.name === closedName)
    assert.equal(record.title, 'Closed project')
    assert.equal(record.archived, true)
    assert.equal(record.offloaded, true)
    assert.equal(list.find(item => item.name === 'online-archive').offloaded, undefined)
  }
  const meta = await request('/meta', reader)
  assert.equal(meta.status, 200)
  const metadataRows = await meta.json()
  assert.ok(Object.hasOwn(metadataRows, closedName))
  assert.doesNotMatch(JSON.stringify(metadataRows), privateReceipt)
  assert.equal((await request('/online-archive', reader)).status, 200)

  const closedPath = `/${closedName}`
  const recordingPath = `${closedPath}/recording`
  const recording = { id: 'lecture', duration_ms: 1_000, events: [] }
  assert.equal((await request(closedPath)).status, 401)
  assert.equal((await request(`${closedPath}/archive`, { method: 'PATCH', body: { archived: false } })).status, 401)
  const deniedRecording = await request(recordingPath, { method: 'POST', body: recording })
  assert.equal(deniedRecording.status, 401)
  assert.deepEqual(await deniedRecording.json(), { error: 'Unauthorized' })
  app.locals.resolveClassroomPrincipal = () => null
  app.locals.classroomStore = { documentAccess: () => ({ restricted: true, allowed: false, submission: true }) }
  const denied = await request(closedPath, reader)
  assert.equal(denied.status, 403)
  const deniedText = await denied.text()
  assert.doesNotMatch(deniedText, /PROJECT_RESTORE_REQUIRED/)
  assert.doesNotMatch(deniedText, privateReceipt)
  delete app.locals.classroomStore
  for (const [path, options] of [
    [closedPath, reader], [`${closedPath}/source-files`, reader], [`${closedPath}/history/shadow`, reader],
    [`${closedPath}/archive`, { ...operator, method: 'PATCH', body: { archived: false } }],
    [`${closedPath}/build/missing-artifacts`, { ...operator, method: 'POST', body: {} }],
    [recordingPath, { ...operator, method: 'POST', body: recording }],
    [`${recordingPath}/lecture/propose-interval`, { ...operator, method: 'POST', body: { startMs: 0, endMs: 100 } }],
    [`${recordingPath}/lecture/owner-interval`, { ...operator, method: 'PUT', body: { startMs: 0, endMs: 100 } }],
    [`${recordingPath}/lecture/publish`, { ...operator, method: 'POST', body: {} }],
    [closedPath, { ...operator, method: 'DELETE' }],
    ['', { ...operator, method: 'POST', body: { name: closedName, relink: true } }],
  ]) {
    const response = await request(path, options)
    assert.equal(response.status, 409, `${options.method || 'GET'} ${path}`)
    const body = await response.json()
    assert.equal(body.code, PROJECT_RESTORE_REQUIRED)
    assert.match(body.error, /Restore it before trying again/)
    assert.doesNotMatch(JSON.stringify(body), privateReceipt)
  }
  const audio = await fetch(`${origin}/api/projects${recordingPath}/lecture/audio`, {
    method: 'POST', headers: { authorization: `Bearer ${operator.token}`, 'content-type': 'audio/webm' },
    body: Buffer.from('audio'),
  })
  assert.equal(audio.status, 409)
  const audioRejection = await audio.json()
  assert.equal(audioRejection.code, PROJECT_RESTORE_REQUIRED)
  assert.doesNotMatch(JSON.stringify(audioRejection), privateReceipt)

  const gitUrl = `${origin}/git/${closedName}/info/refs?service=git-upload-pack`
  assert.equal((await fetch(gitUrl)).status, 401)
  const git = await fetch(gitUrl, { headers: { authorization: `Basic ${Buffer.from('test-daemon:test-operator').toString('base64')}` } })
  assert.equal(git.status, 200)
  const gitText = await git.text()
  assert.match(gitText, /ERR .*Restore it before trying again/)
  assert.doesNotMatch(gitText, privateReceipt)

  const page = `${origin}/docs/${closedName}/main.html`
  const privatePage = await fetch(page, { headers: { authorization: 'Bearer test-reader' } })
  assert.equal(privatePage.status, 403)
  const pageText = await privatePage.text()
  assert.doesNotMatch(pageText, /PROJECT_RESTORE_REQUIRED/)
  assert.doesNotMatch(pageText, privateReceipt)
  const restoredRequired = await fetch(page, { headers: { 'x-test-reader': 'entitled' } })
  assert.equal(restoredRequired.status, 409)
  const body = await restoredRequired.json()
  assert.equal(body.code, PROJECT_RESTORE_REQUIRED)
  assert.doesNotMatch(JSON.stringify(body), privateReceipt)

  const restoreRequired = { code: PROJECT_RESTORE_REQUIRED, status: 409 }
  await assert.rejects(() => beginProjectSourceTransaction(closedName), restoreRequired)
  await assert.rejects(() => rebuildMissingArtifacts(closedName, { storeRoot: root }), restoreRequired)
  await assert.rejects(() => updateClientSourceManifest(closedName, []), restoreRequired)
  await assert.rejects(() => updateProject(closedName, { archived: false }), restoreRequired)
  assert.deepEqual(await readClientSourceManifest(closedName), ['main.md'])
  assert.deepEqual(await readdir(closed), ['project.json'])
  assert.equal(await readFile(metadata, 'utf8'), marker)
})
