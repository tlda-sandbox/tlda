// Somebody who took an earlier term is still signed in to it. The plugin says so
// before it sends anything; what the server does with work that comes anyway is
// in classroom-never-refused.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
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
  return { server: `http://127.0.0.1:${backend.server.address().port}` }
}
const REGISTER = 'https://class.example/app.html?course=garden-spring&workspace=classroom-register'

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
  assert.deepEqual(asked, [])
  // A name the class doesn't know is an old copy: said once, and never a dead end for a hand-in.
  assert.equal(await inRightClass({ server, assignmentId: 'old-name', classroomToken: 'garden-spring' }), false)
  assert.equal(await inRightClass({ server, assignmentId: 'old-name', classroomToken: 'garden-spring', anyway: 'Submit anyway' }), true)
  assert.deepEqual(asked.splice(0), Array(2).fill('This looks like an old copy of the homework.'))
  assert.equal(await inRightClass({ server, assignmentId: 'spring-beds', classroomToken: 'garden-fall' }), false)
  assert.deepEqual(asked, ['This homework is for Gardening, spring, but you are connected to Gardening, fall.'])
  assert.deepEqual(opened, [REGISTER])
})
