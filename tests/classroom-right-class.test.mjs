// Somebody who took an earlier term is still signed in to it. Their homework
// for this term must not be filed there: the server refuses it and names both
// classes, and the plugin says so before it sends anything.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { zipSync, strToU8 } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const require = createRequire(import.meta.url)
const { mockVscode, withVscode } = require('../extensions/tlda-classroom-positron/test/vscode-mock.js')

async function twoTerms(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'right-class-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log'), readerUrls: ['https://class.example/'] })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  for (const [id, title] of [['garden-fall', 'Gardening, fall'], ['garden-spring', 'Gardening, spring']]) {
    backend.store.upsertCourse({ id, title, preferredName: 'Fern' })
    backend.store.registerStudent({ courseId: id, preferredName: 'Bea', universityLogin: 'bea', enrollmentToken: id })
  }
  backend.store.upsertAssignment({ id: 'spring-beds', courseId: 'garden-spring', title: 'Beds', dueAt: '2027-01-21T00:00:00Z' })
  return { store: backend.store, server: `http://127.0.0.1:${backend.server.address().port}` }
}
const archiveBytes = Buffer.from(zipSync({ 'beds.html': strToU8('<div id="ans-beds">Seven.</div>') }))
const REGISTER = 'https://class.example/app.html?course=garden-spring&workspace=classroom-register'

test('a homework of one class is refused from a sign-in to another, and nothing is filed', async t => {
  const { store, server } = await twoTerms(t)
  const { submitSubmissionArchive } = require('../extensions/tlda-classroom-positron/src/classroom-upload.js')
  const homework = { server, archiveBytes, pagePath: 'beds.html' }
  await assert.rejects(submitSubmissionArchive({ ...homework, assignmentId: 'spring-beds', classroomToken: 'garden-fall' }), error => {
    assert.equal(error.status, 409)
    assert.equal(error.message, 'This homework is for Gardening, spring, and you are signed in to Gardening, fall. Nothing was handed in.')
    assert.equal(error.otherClass.registerUrl, REGISTER)
    return true
  })
  assert.equal(store.getSubmission('spring-beds', 'garden-fall:bea'), null)
  assert.ok((await submitSubmissionArchive({ ...homework, assignmentId: 'spring-beds', classroomToken: 'garden-spring' })).submittedAt)
  // A homework nobody has set up names no class, and is still stored.
  assert.ok((await submitSubmissionArchive({ ...homework, assignmentId: 'not-set-up', classroomToken: 'garden-fall' })).submittedAt)
})

test('the plugin asks first, and its button opens the right class', async t => {
  const { server } = await twoTerms(t)
  const asked = [], opened = []
  const vscode = mockVscode({
    window: { async showWarningMessage(message, _options, ...buttons) { asked.push(message); return buttons[0] } },
    env: { async openExternal(uri) { opened.push(uri) } },
    Uri: { parse: value => value },
  })
  const { loaded: [{ inRightClass }], restore } = withVscode(vscode, ['right-class.js'])
  t.after(restore)
  assert.equal(await inRightClass({ server, assignmentId: 'spring-beds', classroomToken: 'garden-spring' }), true)
  assert.equal(await inRightClass({ server, assignmentId: 'not-set-up', classroomToken: 'garden-fall' }), true)
  assert.deepEqual(asked, [])
  assert.equal(await inRightClass({ server, assignmentId: 'spring-beds', classroomToken: 'garden-fall' }), false)
  assert.deepEqual(asked, ['This homework is for Gardening, spring, but you are connected to Gardening, fall.'])
  assert.deepEqual(opened, [REGISTER])
})
