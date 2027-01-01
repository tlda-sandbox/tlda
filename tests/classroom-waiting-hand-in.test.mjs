// Pressing Submit always counts: a homework whose header is broken still goes
// in, and one submitted before signing in goes in once somebody has, as them
// only if they say so.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { zipSync, strToU8 } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const require = createRequire(import.meta.url)
const { mockVscode, withVscode } = require('../extensions/tlda-classroom-positron/test/vscode-mock.js')
const { homeworkHeader } = require('../extensions/tlda-classroom-positron/src/classroom-upload.js')
const SERVER = 'tlda-classroom-server: "https://class.example"', NAME = 'tlda-classroom-assignment: "beds"'

test('what is left of a broken header is still read', () => {
  const whole = { server: 'https://class.example', assignmentId: 'beds' }
  for (const [what, text, expected] of [
    ['whole', `---\n${SERVER}\n${NAME}\n---\nx`, whole],
    ['Windows line ends', `---\r\n${SERVER}\r\n${NAME}\r\n---\r\nx`, whole],
    ['no closing line', `---\n${SERVER}\n${NAME}\n\n# Beds`, whole],
    ['no opening line', `${SERVER}\n${NAME}\n---\n# Beds`, whole],
    ['text or a hidden mark above it', `\uFEFFmy homework\n---\n${SERVER}\n${NAME}\n---`, whole],
    ['another line that is not YAML', `---\ntitle: "Beds: part "one"\n\t${SERVER}\n${NAME}\n---`, whole],
    ['a server that is no address', `---\ntlda-classroom-server: class\n${NAME}\n---`, { server: null, assignmentId: 'beds' }],
    ['no header', '# Beds\n', { server: null, assignmentId: null }],
  ]) assert.deepEqual(homeworkHeader(text), expected, what)
})

async function editor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log') })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  Object.assign(t, { files: dir })
  const { store } = backend, server = `http://127.0.0.1:${backend.server.address().port}`
  store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
  for (const name of ['Ada', 'Bo']) store.registerStudent({ courseId: 'garden', preferredName: name, universityLogin: name.toLowerCase(), enrollmentToken: name })
  store.upsertAssignment({ id: 'beds', courseId: 'garden', title: 'Beds', dueAt: '2999-01-21T23:59:00-05:00' })
  const kept = new Map(), asked = [], answers = []
  const say = async (message, options, ...buttons) => {
    asked.push(`${message} ${options?.detail || ''}`)
    const answer = answers.shift()
    assert.ok(answer === undefined || buttons.includes(answer), `${message} offers ${buttons}, not ${answer}`)
    return answer
  }
  const vscode = mockVscode({ window: { showWarningMessage: say, showInputBox: async () => undefined, withProgress: (_options, work) => work({ report() {} }) },
    env: { uriScheme: 'vscode', openExternal: async () => true }, Uri: { parse: value => value } })
  vscode.CancellationTokenSource = class { cancel() {} }
  const { loaded: [commands, connect, storage], restore } = withVscode(vscode, ['submit-command.js', 'connect.js', 'waiting-hand-in.js'])
  t.after(restore)
  const key = `tldaClassroom.studentToken:${server}`
  connect.installConnect({ subscriptions: [], secrets: { get: async name => kept.get(name), store: async (name, value) => { kept.set(name, value) }, delete: async name => { kept.delete(name) } } })
  const file = path.join(dir, 'beds.qmd')
  const work = text => {
    fs.writeFileSync(file, text)
    return { server, assignmentId: 'beds', file, pressedAt: new Date(Date.now() - 20 * 60_000).toISOString(), pagePath: 'beds.html', notSent: [], source: text,
      archiveBytes: Buffer.from(zipSync({ 'beds.html': strToU8(`<div id="ans-beds">${text}</div>`) })) }
  }
  return { backend, server, signedInAs: () => kept.get(key), store, vscode, commands, waiting: storage.waitingHandIns(path.join(dir, 'waiting')), work, file, asked, answers, signIn: name => name ? kept.set(key, name) : kept.delete(key) }
}

test('submitted before connecting: it says so, survives a restart, and goes in afterwards with both times', async t => {
  const { store, vscode, commands, waiting, work, asked, answers, signIn } = await editor(t)
  const first = work('Six.'), second = work('Seven.')
  waiting.keep(first)
  waiting.keep(second)
  await commands.sendKept(second, waiting)
  assert.match(asked[0], /^Not handed in yet\. It’ll go in when you connect/)
  await commands.offerWaiting(waiting)
  assert.equal(asked.length, 1, 'nobody is signed in, so nobody is asked')
  assert.equal(waiting.all().length, 1, 'only the newer one is kept')

  signIn('Ada')
  answers.push('Hand it in')
  await commands.offerWaiting(waiting)
  assert.match(asked[1], /^Hand in the homework you submitted on .*, as Ada\?/)
  const held = store.getSubmission('beds', 'garden:ada')
  assert.equal(held.handIns[0].pressedAt, second.pressedAt)
  assert.ok(Date.parse(held.submittedAt) > Date.parse(second.pressedAt))
  assert.match(vscode.calls.info[0], /^Handed in beds at .*, as Ada\.$/)
  assert.deepEqual(waiting.all(), [])
})

test('on a shared computer it is not sent as somebody else, and a file changed since is said to be', async t => {
  const { store, commands, waiting, work, file, asked, answers, signIn } = await editor(t)
  waiting.keep(work('Ada’s work.'))
  fs.writeFileSync(file, 'Changed.')
  signIn('Bo')
  await commands.offerWaiting(waiting)
  assert.match(asked[0], /as Bo\? .*You’ve changed that file since/)
  assert.equal(store.getSubmission('beds', 'garden:bo'), null)
  assert.equal(waiting.all().length, 1, 'closing the question decides nothing')
  answers.push('Forget it')
  await commands.offerWaiting(waiting)
  assert.deepEqual(waiting.all(), [])
})

test('a sign-in that has ended is asked for again, and the work waits for it', async t => {
  const { store, commands, waiting, work, asked, signIn } = await editor(t)
  const mine = work('Seven.')
  waiting.keep(mine)
  signIn('a sign-in that ended')
  await commands.sendKept(mine, waiting)
  assert.match(asked[0], /^Not handed in yet/)
  assert.equal(waiting.all().length, 1)
  signIn('Ada')
  await commands.sendKept(mine, waiting)
  assert.ok(store.getSubmission('beds', 'garden:ada'))
})

test('homework for another class, or under an old name, goes in when the student says so', async t => {
  const { store, commands, waiting, work, asked, answers, signIn } = await editor(t)
  store.upsertCourse({ id: 'pond', title: 'Ponds', preferredName: 'Fern' })
  store.upsertAssignment({ id: 'reeds', courseId: 'pond', title: 'Reeds', dueAt: '2999-01-21T23:59:00-05:00' })
  signIn('Ada')
  for (const [assignmentId, question] of [['reeds', /homework is for Ponds/], ['week1', /old copy/], ['unnamed', null]]) {
    const odd = { ...work(assignmentId), assignmentId }
    waiting.keep(odd)
    if (question) answers.push('Submit anyway')
    await commands.sendKept(odd, waiting)
    if (question) assert.match(asked.pop(), question)
  }
  assert.deepEqual(asked, [], 'a file with no name asks nothing')
  assert.deepEqual(store.needsSorting('garden').map(row => row.assignmentId), ['reeds', 'week1', 'unnamed'])
})

test('a class server that is down, restarting or wrong for a while never costs a sign-in', async t => {
  const { backend, store, commands, waiting, work, asked, signIn, signedInAs } = await editor(t)
  const listeners = backend.server.listeners('request')
  const answer = instead => { backend.server.removeAllListeners('request'); for (const listener of instead ? [instead] : listeners) backend.server.on('request', listener) }
  const says = (status, type, body) => (request, response) => { request.resume(); response.writeHead(status, { 'content-type': type }).end(body) }
  const mine = work('Seven.')
  signIn('Ada')
  for (const [what, instead] of [
    ['no answer at all', (request, response) => response.destroy()],
    ['restarting', says(503, 'text/html', '<h1>Service Unavailable</h1>')],
    ['a server error', says(500, 'application/json', '{"error":"database is locked"}')],
    ['refused by something in front of it', says(401, 'text/html', '<h1>Sign in to the Wi-Fi</h1>')],
    ['refused by the class server', says(401, 'application/json', '{"error":"Unauthorized"}')],
  ]) {
    waiting.keep(mine)
    answer(instead)
    asked.length = 0
    await commands.sendKept(mine, waiting)
    assert.equal(signedInAs(), 'Ada', what)
    assert.equal(waiting.all().length, 1, what)
    assert.equal(asked.some(line => /connect to your class/.test(line)), what === 'refused by the class server', what)
  }
  answer(null)
  asked.length = 0
  // And the same sign-in still works, however long afterwards.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120 * 86_400_000 })
  await commands.sendKept(mine, waiting)
  assert.deepEqual(asked, [])
  assert.ok(store.getSubmission('beds', 'garden:ada'))
})

/** Holds the class server's answers to hand-ins, which it has already taken, until they are let go. */
function holdAnswers(backend) {
  const listeners = backend.server.listeners('request'), held = []
  let holding = true
  backend.server.removeAllListeners('request')
  backend.server.on('request', (request, response) => {
    if (holding && /\/mine\/upload/.test(request.url)) {
      const end = response.end.bind(response)
      response.end = (...args) => { held.push(() => end(...args)); return response }
    }
    for (const listener of listeners) listener(request, response)
  })
  return { held, letGo() { holding = false; for (const answer of held.splice(0)) answer() } }
}
const settled = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 20)); assert.ok(check()) }

for (const count of [2, 3]) test(`${count === 2 ? 'submitted again' : 'submitted three times'} before the first answer comes back: the last version goes too, and is the one reported`, async t => {
  const { backend, store, vscode, commands, waiting, work, signIn } = await editor(t)
  signIn('Ada')
  const answers = holdAnswers(backend)
  const versions = ['Six.', 'Seven.', 'Eight.'].slice(0, count).map(text => ({ ...work(text), pressedAt: new Date().toISOString() }))
  waiting.keep(versions[0])
  const first = commands.sendKept(versions[0], waiting)
  await settled(() => answers.held.length === 1)
  for (const version of versions.slice(1)) { waiting.keep(version); await commands.sendKept(version, waiting) }
  assert.equal(waiting.all().length, 1)
  assert.deepEqual(vscode.calls.info, [], 'nothing says it is handed in yet')
  answers.letGo()
  await first
  const mine = store.getSubmission('beds', 'garden:ada'), last = versions.at(-1)
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
  assert.deepEqual(store.receipts('beds', ['garden:ada']).map(row => row.sha256).sort(), [versions[0], last].map(version => sha256(version.archiveBytes)).sort())
  assert.ok(fs.readFileSync(path.join(t.files, mine.contentRef, 'received', mine.archiveFile)).equals(last.archiveBytes), 'the class server holds the last version, byte for byte')
  assert.equal(vscode.calls.info.length, 1)
  assert.match(vscode.calls.info[0], new RegExp(new Date(mine.submittedAt).toLocaleString().replace(/[/.]/g, '\\$&')))
  assert.deepEqual(waiting.all(), [])
})

test('the editor closed with an answer still to come: the newer version is there when it opens again, whatever became of the older', async t => {
  const { backend, store, commands, waiting, work, asked, answers: choices, signIn } = await editor(t)
  signIn('Ada')
  const answers = holdAnswers(backend)
  const older = work('Six.'), newer = work('Seven.')
  waiting.keep(older)
  const first = commands.sendKept(older, waiting)
  await settled(() => answers.held.length === 1)
  waiting.keep(newer)
  // Another window of the editor, which knows nothing of this one's sending.
  waiting.forget(older)
  const [kept] = waiting.all()
  assert.ok(kept.archiveBytes.equals(newer.archiveBytes), 'the older one arriving does not take the newer one away')
  answers.letGo()
  await first
  assert.equal(store.receipts('beds', ['garden:ada']).length, 2)
  choices.push('Hand it in')
  waiting.keep(newer)
  await commands.offerWaiting(waiting)
  assert.match(asked.at(-1), /^Hand in the homework you submitted on/)
  assert.equal(store.receipts('beds', ['garden:ada']).length, 2, 'the same version again is the same hand-in')
  assert.deepEqual(waiting.all(), [])
})

test('two files that do not say which homework they are do not replace each other', async t => {
  const { waiting, work } = await editor(t)
  for (const file of ['/one.qmd', '/two.qmd']) waiting.keep({ ...work(file), assignmentId: 'unnamed', file })
  assert.deepEqual(waiting.all().map(one => one.file).sort(), ['/one.qmd', '/two.qmd'])
})
