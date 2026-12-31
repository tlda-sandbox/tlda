// Marking, from start to finish, in the built Classroom page against a private
// server: a made-up class's homework is opened, written on with a mouse and a
// pencil, given back, seen by its student, changed, and handed in again.
//
// Usage:
//   node tests/classroom-marking.browser.mjs [--dist /path/to/dist] [--shots <folder>]
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Transform } from 'node:stream'
import { chromium } from 'playwright'
import { strToU8, zipSync } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const flag = name => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? null : process.argv[at + 1] }
const dist = path.resolve(flag('dist') || 'dist'), shots = flag('shots')
if (!fs.existsSync(path.join(dist, 'classroom.html'))) throw new Error(`There is no built Classroom page at ${dist}/classroom.html. Run vite build, or pass --dist <folder>.`)

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marking-'))
let backend, behind
const start = async () => {
  backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log') })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  behind = backend.server.address().port
}
await start()

// The page and the server on one address, as on the class server.
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.wasm': 'application/wasm' }
const site = http.createServer((request, response) => {
  const { pathname } = new URL(request.url, origin)
  const file = path.join(dist, path.normalize(pathname === '/' ? '/classroom.html' : pathname))
  if (!/^\/(api|docs|sync)\//.test(pathname) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    response.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' })
    const at = { http: origin, ws: origin.replace('http', 'ws') }
    return response.end(!file.endsWith('classroom.html') ? fs.readFileSync(file)
      : fs.readFileSync(file, 'utf8').replace(/window\.__TLDA_CONFIG__=.*?<\/script>/, `window.__TLDA_CONFIG__=${JSON.stringify({ name: 'marking', database: at, store: at, licenseKey: '', pages: 'store', frontend: 'classroom', basePath: '/' })}</script>`))
  }
  request.pipe(http.request({ port: behind, path: request.url, method: request.method, headers: request.headers }, answer => { response.writeHead(answer.statusCode, answer.headers); answer.pipe(response) })
    .on('error', () => response.destroy()))
})
// How long what is drawn takes to reach the server: a poor connection's.
let lag = 0
const slowly = () => new Transform({ transform(chunk, _encoding, done) { setTimeout(done, lag, null, chunk) } })
site.on('upgrade', (request, socket, head) => {
  const through = net.connect(behind, '127.0.0.1', () => {
    through.write(`${request.method} ${request.url} HTTP/1.1\r\n${request.rawHeaders.reduce((text, value, i) => text + value + (i % 2 ? '\r\n' : ': '), '')}\r\n`)
    through.write(head); socket.pipe(slowly()).pipe(through).pipe(socket)
  })
  for (const end of [socket, through]) end.on('error', () => { socket.destroy(); through.destroy() })
})
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve))
const origin = `http://localhost:${site.address().port}`

const { store } = backend
store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
store.registerInstructor({ courseId: 'garden', displayName: 'Fern', universityLogin: 'fern', token: 'fern' })
for (const name of ['Ada', 'Bo']) store.registerStudent({ courseId: 'garden', preferredName: name, universityLogin: name.toLowerCase(), enrollmentToken: name })
store.upsertAssignment({ id: 'beds', courseId: 'garden', title: 'Beds', dueAt: '2999-01-21T23:59:00-05:00' })
const box = (id, text) => `<div id="ans-${id}" class="callout-answer" style="border:1px solid #999;padding:1em"><p>${text}</p></div>`
// Long enough that what is marked starts out below the window.
const homework = text => zipSync({ 'hw.html': strToU8(`<!doctype html><html><head><meta charset="utf-8"><title>Beds</title></head><body><h1>Beds</h1>${'<p>About gardens.</p>'.repeat(60)}${box('beds', text)}${'<p>More about gardens.</p>'.repeat(60)}</body></html>`) })
const handIn = async (who, text) => {
  const response = await fetch(`${origin}/api/classroom/assignments/beds/mine/upload`, { method: 'POST', headers: { 'content-type': 'application/zip', 'x-tlda-student-token': who }, body: homework(text) })
  assert.equal(response.status, 200)
}
await handIn('Ada', 'Six beds.')
await handIn('Bo', 'Nine beds.')

const browser = await chromium.launch()
try {
  const person = async token => {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    const problems = []
    page.on('pageerror', error => problems.push(String(error)))
    return { context, page, problems, open: () => page.goto(`${origin}/?course=garden&classroomToken=${token}`) }
  }
  const shape = (page, type) => page.locator(`.tl-shape[data-shape-type="${type}"]:visible`)
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }) }
  const count = async (locator, wanted, what) => {
    for (const end = Date.now() + 20_000; Date.now() < end && await locator.count() !== wanted;) await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(await locator.count(), wanted, what)
  }
  // What a marking shows of the answer, read inside the copy it carries.
  const answers = async page => {
    const read = async () => (await page.locator('iframe[srcdoc]:visible').evaluateAll(frames => frames.map(frame => new DOMParser().parseFromString(frame.srcdoc, 'text/html').body.textContent.trim()))).filter(text => /beds\.$/.test(text))
    for (const end = Date.now() + 10_000; Date.now() < end && !(await read()).length;) await page.waitForTimeout(200)
    return read()
  }

  const fern = await person('fern'), { page } = fern
  const panel = page.locator('.tlda-marking-panel')
  const openWork = async name => {
    await fern.open()
    await page.locator('.classroom-gradebook tr', { hasText: name }).first().locator('td button').first().click()
    await panel.getByText(name, { exact: true }).waitFor()
  }
  const state = async (name, wanted) => {
    await fern.open()
    await page.locator('.classroom-gradebook tr', { hasText: name }).first().getByRole('button', { name: wanted, exact: true }).waitFor()
  }
  const drawing = () => page.locator('[data-testid="tools.draw"], [title*="Draw"], [aria-label*="Draw"]').first().click()
  const mouse = async y => {
    await drawing()
    await page.mouse.move(420, y); await page.mouse.down()
    for (let i = 0; i < 20; i++) await page.mouse.move(420 + i * 10, y + (i % 2) * 12)
    await page.mouse.up()
  }
  const pencil = async y => {
    await drawing()
    const cdp = await fern.context.newCDPSession(page)
    const touch = (type, x, dy, buttons = 1) => cdp.send('Input.dispatchMouseEvent', { type, x, y: y + dy, button: 'left', buttons, pointerType: 'pen', force: 0.6, clickCount: 1 })
    await touch('mousePressed', 420, 0)
    for (let i = 0; i < 20; i++) await touch('mouseMoved', 420 + i * 10, (i % 3) * 8)
    await touch('mouseReleased', 610, 0, 0)
  }

  // Open, and write on it with a mouse and a pencil.
  await openWork('Ada')
  await panel.getByText('Writing · not recorded').waitFor()
  assert.deepEqual(await answers(page), ['Six beds.'], 'the answer to mark is there to read')
  await mouse(480)
  await count(shape(page, 'draw'), 1, 'the mouse draws')
  await pencil(560)
  await count(shape(page, 'draw'), 2, 'the pencil draws')
  await shot(page, '1-written')

  // Give it back.
  await panel.getByRole('button', { name: 'Return', exact: true }).click()
  await panel.getByText('returned to Ada').waitFor()
  assert.equal(backend.store.getSubmission('beds', 'garden:ada').gradingStatus, 'returned')
  console.log('ok: opened, written on with a mouse and a pencil, and given back')

  // What the student sees. Bo sees nothing of it.
  const seen = async (token, markings) => {
    const reader = await person(token)
    await reader.open()
    await reader.page.locator('.classroom-gradebook td button').first().click()
    const inbox = reader.page.locator('.classroom-sticky-inbox')
    await inbox.waitFor()
    if (markings) {
      await inbox.getByRole('button').first().click()
      await count(inbox.getByText('Fern'), markings, `${token} has ${markings} from Fern`)
      await inbox.getByText('Fern').last().click()
      // One given back again lies over the one it replaces.
      await count(shape(reader.page, 'av-sticky'), markings, `${token} sees what was given back`)
      assert.ok((await answers(reader.page)).includes('Six beds.'))
    } else assert.equal(await inbox.getByText('Fern').count(), 0, `${token} has none`)
    await shot(reader.page, `student-${token}-${markings}`)
    assert.deepEqual(reader.problems, [])
    await reader.context.close()
  }
  await seen('Ada', 1)
  await seen('Bo', 0)
  console.log('ok: the student sees it, and nobody else does')

  // The server is restarted, as for an update: nothing marked is lost.
  await page.goto(`${origin}/api/health`)
  await backend.close()
  await start()

  // Change a mark: opened again, on a browser that has not been here before,
  // it is on screen with its own buttons.
  await page.evaluate(() => localStorage.clear())
  await openWork('Ada')
  await page.waitForTimeout(1500)
  const { y } = await shape(page, 'av-sticky').boundingBox()
  assert.ok(y >= 0 && y < 600, `the marking opens on screen, not at ${y}`)
  await panel.getByRole('button', { name: 'Unwrap' }).click()
  await panel.getByText('Writing · not recorded').waitFor()
  await count(shape(page, 'draw'), 2, 'what was written before is still there')
  await mouse(640)
  await count(shape(page, 'draw'), 3, 'and can be added to')
  await panel.getByRole('button', { name: 'Return', exact: true }).click()
  await panel.getByText('returned to Ada').waitFor()
  await shot(page, '2-changed')
  await seen('Ada', 2)
  console.log('ok: a mark changed and given back again')

  // Handed in again after marking: new work, to be marked afresh.
  await handIn('Ada', 'Eight beds.')
  await state('Ada', 'ungraded')
  await openWork('Ada')
  await panel.getByText('Writing · not recorded').waitFor()
  assert.deepEqual(await answers(page), ['Eight beds.'], 'the new answer, not the one marked before')
  assert.equal(await shape(page, 'draw').count(), 0)
  await mouse(480)
  await count(shape(page, 'draw'), 1, 'it can be written on')
  // Next goes on only once the server has the marking.
  lag = 1500
  await panel.getByRole('button', { name: 'Next', exact: true }).click()
  await panel.getByText('Bo', { exact: true }).waitFor()
  lag = 0
  await state('Ada', 'graded')
  await openWork('Ada')
  await panel.getByText('Saved', { exact: true }).waitFor()
  assert.deepEqual(await answers(page), ['Eight beds.'])
  await shot(page, '3-again')

  // The marking from before is kept with the work it is about.
  await page.locator('.classroom-course-btn').click()
  await page.getByRole('button', { name: /^Earlier hand-in/ }).click()
  await panel.getByText('returned to Ada').waitFor()
  assert.deepEqual(await answers(page), ['Six beds.'])
  await shot(page, '4-earlier')
  assert.deepEqual(fern.problems, [])
  console.log('ok: handed in again, marked afresh, and the earlier marking kept with the earlier work')

  // Where tldraw's license doesn't cover the address, it takes the canvas away
  // after a few seconds. The work can still be read, by both of them.
  backend.store.returnFeedback('beds', 'garden:ada')
  for (const [token, wanted] of [['Ada', /given this back with marks.*can’t be shown/], ['fern', /Marking can’t be done here right now/]]) {
    const context = await browser.newContext()
    await context.route('https://class.example/**', async route => {
      const headers = Object.fromEntries(Object.entries(await route.request().allHeaders()).map(([name, value]) => [name, value.replace('https://class.example', origin)]))
      const answer = await route.fetch({ url: route.request().url().replace('https://class.example', origin), headers })
      const text = /html/.test(answer.headers()['content-type'] || '')
      await route.fulfill({ response: answer, ...(text ? { body: (await answer.text()).replaceAll(origin, 'https://class.example') } : {}) })
    })
    const plain = await context.newPage()
    plain.setDefaultTimeout(20_000)
    await plain.goto(`https://class.example/?course=garden&classroomToken=${token}`)
    await plain.locator('.classroom-gradebook tr', { hasText: 'Ada' }).locator('td button').first().click()
    await plain.getByText(wanted).waitFor()
    await plain.waitForTimeout(7000)
    await plain.frameLocator('.classroom-plain-page iframe').getByText('Eight beds.').waitFor()
    await shot(plain, `no-license-${token}`)
    await context.close()
  }
  console.log('ok: without a license, the work and a line about its marks are still there')
} finally {
  await browser.close()
  site.closeAllConnections?.(); site.close()
  await backend.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(0)
