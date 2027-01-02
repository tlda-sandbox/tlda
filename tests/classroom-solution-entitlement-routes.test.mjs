import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A server asks for its own token, as every real one does; without that, anybody may read any project.
const config = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-classroom-entitlement-config-'))
fs.writeFileSync(path.join(config, 'server.yaml'), 'tokenGating: true\ntokensFromEnvironmentOnly: true\n')
process.env.TLDA_CONFIG_DIR = config
process.env.TLDA_TOKEN_RW = 'entitlement-test-operator'
const { initAuth } = await import('../server/lib/auth.mjs')
initAuth()
const { ClassroomStore } = await import('../server/lib/classroom-store.mjs')
const { createProject, closeProjectStore, initProjectStore, outputDir, readProject, writeSourceFileAsync } = await import('../server/lib/project-store.mjs')
const { default: projectRoutes } = await import('../server/routes/projects.mjs')
const { privateClassroomDocs } = await import('../server/lib/private-classroom-docs.mjs')

const inDays = days => new Date(Date.now() + days * 86_400_000).toISOString()

async function serve() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-classroom-entitlement-'))
  const projects = path.join(dir, 'projects')
  await initProjectStore(projects)
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Instructor', universityLogin: 'instructor', token: 'instructor-secret' })
  store.upsertStudent({ id: 'ada', courseId: 'qtm285', displayName: 'Ada', enrollmentToken: 'ada-secret' })
  store.upsertStudent({ id: 'bo', courseId: 'qtm285', displayName: 'Bo', enrollmentToken: 'bo-secret' })
  store.upsertAssignment({
    id: 'hw1',
    courseId: 'qtm285',
    title: 'Homework 1',
    dueAt: inDays(1),
    templateDocKey: 'hw1-handout',
    templateVersion: 'handout-rev',
    solutionsDocKey: 'hw1-solutions',
    bookPageFile: 'page.html',
  })
  createProject({ name: 'hw1-solutions', title: 'HW1 solutions', documentRoots: [{ path: 'homework.qmd', format: 'html' }] })
  await writeSourceFileAsync('hw1-solutions', 'homework.qmd', 'solution source')
  fs.writeFileSync(path.join(outputDir('hw1-solutions'), 'page.html'), '<p>solution page</p>')
  fs.writeFileSync(path.join(outputDir('hw1-solutions'), 'page-info.json'), JSON.stringify([{ file: 'page.html', format: 'html' }]))

  const app = express()
  app.locals.classroomStore = store
  app.locals.resolveClassroomPrincipal = req => {
    const role = req.headers['x-test-role']
    if (role === 'instructor') {
      const instructor = store.instructorForToken('instructor-secret')
      // The courseId rides along because `isInstructorOf` is course-scoped: a
      // bare `{ role: 'instructor' }` with no course answers false for every
      // course, which is exactly the old model this change removes.
      return instructor ? { role: 'instructor', instructorId: instructor.id, courseId: instructor.courseId, displayName: instructor.displayName, preferredName: instructor.preferredName, pronouns: instructor.pronouns } : null
    }
    if (role === 'ada') return { role: 'student', studentId: 'ada', courseId: 'qtm285' }
    if (role === 'bo') return { role: 'student', studentId: 'bo', courseId: 'qtm285' }
    return null
  }
  app.use('/api/projects', projectRoutes)
  app.get('/docs/:name/:file', (req, _res, next) => {
    req.docsAsset = { name: req.params.name, filePath: req.params.file }
    next()
  }, privateClassroomDocs({ store, projectsDir: projects, readProject }), (req, res) => {
    res.sendFile(path.join(outputDir(req.params.name), req.params.file))
  })
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    store,
    get(route, role) { return fetch(base + route, { headers: { 'x-test-role': role } }) },
    async close() {
      server.close()
      store.close()
      await closeProjectStore()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(config, { recursive: true, force: true })
    },
  }
}

test('a homework’s solution opens to its class when it is due, as a page and never as source', async () => {
  const f = await serve()
  const page = '/docs/hw1-solutions/page.html'
  const project = ['', '/files', '/source/homework.qmd'].map(part => `/api/projects/hw1-solutions${part}`)
  const refused = async (route, role) => assert.ok([401, 403].includes((await f.get(route, role)).status), `${role} was given ${route}`)
  try {
    // Ada has handed in, which opens nothing early.
    f.store.submit({ assignmentId: 'hw1', studentId: 'ada', contentRef: 'submission-hw1-ada' })
    for (const role of ['ada', 'bo', 'nobody']) for (const route of [page, ...project]) await refused(route, role)
    assert.equal((await f.get(page, 'instructor')).status, 200)

    f.store.setDueDate('qtm285', 'hw1', inDays(-1))
    for (const role of ['ada', 'bo']) {
      assert.equal((await f.get(page, role)).status, 200)
      for (const route of project.slice(1)) await refused(route, role)
    }
    for (const route of [page, ...project]) await refused(route, 'nobody')
  } finally {
    await f.close()
  }
})
