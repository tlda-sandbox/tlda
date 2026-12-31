// An editor signs in through the browser: the link that opens it carries a
// one-use code that only the editor that asked can use, and never a sign-in.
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

async function classAndEditor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log'), readerUrls: ['https://class.example/', 'https://old.example/'] })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const server = `http://127.0.0.1:${backend.server.address().port}`
  backend.store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
  backend.store.registerStudent({ courseId: 'garden', preferredName: 'Bea', universityLogin: 'bea', enrollmentToken: 'bea-browser' })
  backend.store.upsertAssignment({ id: 'beds', courseId: 'garden', title: 'Beds', dueAt: '2027-01-21T00:00:00Z' })
  const kept = new Map(), opened = []
  const handlers = []
  const vscode = mockVscode({
    window: { registerUriHandler: handler => { handlers.push(handler); return { dispose() {} } }, showInputBox: () => new Promise(() => {}) },
    env: { uriScheme: 'vscode', async openExternal(uri) { opened.push(uri); return true } },
    Uri: { parse: value => value },
  })
  vscode.CancellationTokenSource = class { cancel() {} }
  const { loaded: [editor], restore } = withVscode(vscode, ['connect.js'])
  t.after(restore)
  editor.installConnect({ subscriptions: [], secrets: { get: async key => kept.get(key), store: async (key, value) => { kept.set(key, value) }, delete: async key => { kept.delete(key) } } })
  /** What the class page does when the student presses Connect at the address the editor opened. */
  const press = async page => {
    const target = new URL((await fetch(page, { redirect: 'manual' })).headers.get('location'))
    const made = await fetch(`${server}/api/classroom/courses/garden/device-transfer`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tlda-student-token': 'bea-browser' }, body: JSON.stringify({ editor: true, challenge: target.searchParams.get('challenge') }) }).then(response => response.json())
    return { target, code: made.transferCode, state: target.searchParams.get('state') }
  }
  const link = params => handlers[0].handleUri({ path: '/classroom-code', query: new URLSearchParams(params).toString() })
  return { server, store: backend.store, vscode, editor, opened, press, link }
}
const until = async check => { for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)) } assert.fail('never happened') }

test('the first hand-in opens the class page, and one press there connects this editor for good', async t => {
  const { server, store, editor, opened, press, link } = await classAndEditor(t)
  const connecting = editor.connect({ server, assignmentId: 'beds' })
  await until(() => opened.length)
  const { target, code, state } = await press(opened[0])
  assert.equal(target.origin + target.pathname, 'https://class.example/app.html')
  assert.equal(target.searchParams.get('course'), 'garden')
  assert.equal(target.searchParams.get('scheme'), 'vscode')
  await link({ server, code, state })
  const token = await connecting
  assert.equal(store.studentForToken(token).id, 'garden:bea')
  assert.notEqual(token, 'bea-browser')
  assert.equal(await editor.connect({ server, assignmentId: 'beds' }), token)
  assert.equal(opened.length, 1)
})

test('a code cannot be used by anybody who only saw the link, nor twice', async t => {
  const { server, editor, opened, press, link, vscode } = await classAndEditor(t)
  const connecting = editor.connect({ server, assignmentId: 'beds' })
  await until(() => opened.length)
  const { code, state } = await press(opened[0])
  const redeem = body => fetch(`${server}/api/classroom/connect/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal((await redeem({ transferCode: code })).status, 410)
  assert.equal((await redeem({ transferCode: code, verifier: 'a guess' })).status, 410)
  const oldWay = await fetch(`${server}/api/classroom/courses/garden/device-transfer/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transferCode: code }) })
  assert.equal(oldWay.status, 404)
  await link({ server, code, state: 'somebody-elses' })
  assert.match(vscode.calls.error[0], /not asked for here/)
  await link({ server, code, state })
  assert.ok(await connecting)
  await link({ server, code, state })
  assert.equal(vscode.calls.error.length, 2)
})
