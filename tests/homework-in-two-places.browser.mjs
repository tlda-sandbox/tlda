// One homework open in two places, on the server students use. Run it after
// `npm run build`: node --import tsx --test tests/homework-in-two-places.browser.mjs
// TLDA_TEST_BROWSER=webkit runs it in Safari's engine, and TLDA_TEST_DEVICE='iPhone 13'
// or 'iPad (gen 7)' at that size, by touch. TLDA_TEST_PAGE=plain runs it on the plain
// page a homework opens as where tldraw's license does not cover the address.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, request } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import * as playwright from 'playwright'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
// Never the synchronous kind: Git is talking to the server in this process.
const run = promisify(execFile)
const built = name => fileURLToPath(new URL(`../dist/${name}`, import.meta.url))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const qmd = '---\ntitle: Homework\n---\n\n{{< include shared/setup.qmd >}}\n\n::: {#exr-one .callout-exercise}\nExplain.\n:::\n\n::: {#ans-exr-one .callout-answer}\n\n:::\n\n'
  + '```{r}\nbeds <- read.csv("data/beds.csv")\n```\n\n::: {#exr-two .callout-exercise}\nCompute.\n:::\n\n'
  + '::: {#ans-exr-two .callout-answer}\n\n```{r}\n#| label: cell-two\ndouble(mean(beds$size))\n```\n\n:::\n\n```{r}\nbeds <- NULL\n```\n\n::: {#exr-three .callout-exercise}\nCompare.\n:::\n\n::: {#ans-exr-three .callout-answer}\n\nSay which bed is bigger, and why.\n\n:::\n'
const handout = {
  'hw/hw.qmd': strToU8(qmd),
  'hw/shared/setup.qmd': strToU8('```{r}\n#| include: false\ndouble <- function(x) 2 * x\n```\n'),
  'hw/data/beds.csv': strToU8('size\n4\n6\n'),
}
const html = '<!doctype html><html><head><title>Homework</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main><div id="exr-one" class="callout callout-exercise"><p>Explain.</p></div><div id="ans-exr-one" class="callout callout-answer"><div class="callout-header"><div class="callout-title-container">Answer</div></div><div class="callout-body"></div></div><div id="exr-two" class="callout callout-exercise"><p><span class="theorem-title"><strong>Exercise 36.2</strong></span></p><div class="callout-header"><div class="callout-title-container"><span class="screen-reader-only">Exercise</span></div></div><p>Compute.</p></div><div id="ans-exr-two" class="callout callout-answer"><div class="callout-header"><div class="callout-title-container">Answer</div></div><div class="callout-body"></div></div><div id="exr-three" class="callout callout-exercise"><p><span class="theorem-title"><strong>Exercise 36.3</strong></span></p><p>Compare.</p></div><div id="ans-exr-three" class="callout callout-answer"><div class="callout-header"><div class="callout-title-container">Answer</div></div><div class="callout-body"><p>Say which bed is bigger, and why.</p></div></div></main></body></html>'
const { defaultBrowserType, ...size } = playwright.devices[process.env.TLDA_TEST_DEVICE] || { viewport: { width: 1280, height: 800 } }
const device = () => browser.newContext(size)
let dir, backend, browser, origin, students = 0

before(async () => {
  for (const name of ['classroom-notebook.js', 'classroom.html']) assert.ok(existsSync(built(name)), `${built(name)} is missing; npm run build makes it`)
  dir = mkdtempSync(join(tmpdir(), 'homework-two-places-'))
  const book = join(dir, 'pub/static/book/homework')
  mkdirSync(join(book, 'handouts'), { recursive: true })
  for (const name of ['files', 'rooms']) mkdirSync(join(dir, name))
  writeFileSync(join(dir, 'pub/manifest.json'), '{}')
  writeFileSync(join(book, 'hw.html'), html)
  writeFileSync(join(book, 'handouts/hw-handout.zip'), zipSync(handout))
  backend = createClassroomBackend({ database: join(dir, 'classroom.db'), filesRoot: join(dir, 'files'), roomsRoot: join(dir, 'rooms'),
    clientLogFile: join(dir, 'client.log'), publicationManifestPath: join(dir, 'pub/manifest.json') })
  backend.store.upsertCourse({ id: 'gardening', title: 'Gardening', preferredName: 'Instructor' })
  backend.store.upsertAssignment({ id: 'hw', courseId: 'gardening', title: 'Homework', dueAt: '2027-01-21', bookPageFile: 'homework/hw.html' })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${backend.server.address().port}`
  browser = await playwright[process.env.TLDA_TEST_BROWSER || 'chromium'].launch()
})
// In Safari's engine an open homework takes a gigabyte, and a machine holds fifteen.
afterEach(() => Promise.all(browser.contexts().map(context => context.close())))
after(async () => {
  await browser?.close()
  await backend?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

// The homework, on tlda's canvas or as a plain page.
const plain = process.env.TLDA_TEST_PAGE === 'plain'
const on = page => plain ? page : page.frameLocator('.classroom-reader iframe')
const canvasOnly = plain && 'there is no canvas on the plain page'
function student() {
  const name = `student-${++students}`, token = String(students).padStart(64, '0')
  backend.store.upsertStudent({ id: `gardening:${name}`, courseId: 'gardening', displayName: name, enrollmentToken: token })
  const open = async context => {
    const page = await context.newPage()
    await page.goto(`${origin}/classroom/assignments/hw/draft?classroomToken=${token}`)
    if (plain) await page.goto(`${origin}/classroom/assignments/hw/draft/page`)
    await on(page).locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 })
    return page
  }
  const saved = async () => (await (await fetch(`${origin}/api/classroom/assignments/hw/draft/source`, { headers: { 'x-tlda-student-token': token } })).json()).document
  const handIns = async () => (await (await fetch(`${origin}/api/classroom/assignments/hw/mine`, { headers: { 'x-tlda-student-token': token } })).json()).handIns?.length ?? 0
  const editor = async change => {
    const folder = mkdtempSync(join(dir, 'editor-'))
    const git = (...args) => run('git', ['-C', folder, '-c', 'user.name=x', '-c', 'user.email=x@example.test', ...args])
    await run('git', ['clone', '-q', `${origin.replace('//', `//x:${token}@`)}/git/classroom/assignments/hw/draft.git`, folder])
    writeFileSync(join(folder, 'hw.qmd'), change(readFileSync(join(folder, 'hw.qmd'), 'utf8')))
    await git('commit', '-qam', 'edit')
    await git('push', '-q')
  }
  const files = async () => unzipSync(new Uint8Array(await (await fetch(`${origin}/api/classroom/assignments/hw/draft/homework.zip`, { headers: { 'x-tlda-student-token': token } })).arrayBuffer()))
  return { open, saved, files, handIns, editor, token }
}
/** Move the canvas until this is on screen, as a wheel over the page does. */
async function bring(locator) {
  if (plain) return
  for (let tries = 0; tries < 20; tries++) {
    const away = await locator.evaluate(node => {
      const frame = window.frameElement.getBoundingClientRect(), scale = frame.width / window.frameElement.offsetWidth
      const box = node.getBoundingClientRect(), top = frame.top + box.top * scale, bottom = frame.top + box.bottom * scale
      const room = window.parent.innerHeight
      const by = top < 60 ? top - 60 : bottom > room - 60 ? Math.min(bottom - room + 60, top - 60) : 0
      if (Math.abs(by) > 1) node.dispatchEvent(new WheelEvent('wheel', { deltaY: by, bubbles: true, cancelable: true }))
      return Math.abs(by)
    })
    if (away <= 1) return
    await sleep(100)
  }
  assert.fail('the canvas never brought it on screen')
}
async function press(locator, options) { await bring(locator); await locator.click(options) }
async function write(page, text, delay = 0) {
  const answer = on(page).locator('#ans-exr-one')
  // Its left end: the page may have been moved aside, with the rest off the screen.
  await press(answer.locator('.nb-empty:visible, .cm-content, .nb-piece').last(), { position: { x: 12, y: 10 } })
  await answer.locator('.cm-content').waitFor()
  await page.keyboard.press('Control+End')
  await page.keyboard.type(text, { delay })
}
/** After handing in, the page shows what went in until somebody goes back to work. */
const backToWork = page => page.locator('.nb-review-bar').getByRole('button', { name: 'Back' }).click()
// A chunk's controls are there once it is pointed at, or tapped.
async function runCode(page) {
  const cell = on(page).locator('#ans-exr-two .nb-cell')
  if (size.hasTouch) await press(cell.locator('.nb-code').last())
  else { await bring(cell); await cell.hover() }
  await press(cell.locator('button[aria-label="Run"]'))
}
const shown = async page => (await on(page).locator('#ans-exr-one .callout-body').innerText()).trim().replace(/\s*\n\s*/g, '\n')
const until = async (check, ms = 12_000) => {
  const deadline = Date.now() + ms
  while (!await check()) { if (Date.now() > deadline) return false; await sleep(100) }
  return true
}
const times = (text, part) => text.split(part).length - 1

const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

test('two devices slowly typing in one answer keep every word of both, once', { timeout: 60_000 }, async () => {
  const { open, saved } = student()
  const laptop = await open(await device()), tablet = await open(await device())
  const [first, second] = ['laptop one two three four five six', 'tablet uno dos tres cuatro cinco seis']
  await Promise.all([write(laptop, first, 90), sleep(400).then(() => write(tablet, second, 90))])
  assert.ok(await until(async () => (await saved()).includes(first) && (await saved()).includes(second)), await saved())
  assert.ok(await until(async () => await shown(laptop) === await shown(tablet)), 'the two screens never agreed')
  const document = await saved()
  assert.deepEqual([times(document, 'laptop'), times(document, 'tablet'), times(document, 'Version saved first')], [1, 1, 1], document)
  assert.doesNotMatch(document, /<{7}|>{7}/)
})

test('an open page shows what an editor sent, and saves what is typed next', { timeout: 60_000 }, async () => {
  const { open, saved, editor } = student()
  const page = await open(await device())
  await write(page, 'from the page')
  assert.ok(await until(async () => (await saved()).includes('from the page')))
  await editor(text => text.replace('from the page', 'from the page\n\nfrom the editor'))
  assert.ok(await until(async () => (await shown(page)).includes('from the editor')), await shown(page))
  await page.keyboard.type(' and on')
  assert.ok(await until(async () => /from the page and on\n\nfrom the editor/.test(await saved())), await saved())
})

test('starting text that was changed a little is shown as it was left when the homework is opened again', { timeout: 60_000 }, async () => {
  const { open, editor } = student()
  await editor(text => text.replace('::: {#ans-exr-three .callout-answer}\n\nSay which bed is bigger, and why.', '::: {#ans-exr-three .callout-answer}\n\nSay which bed is bigger, and why. The *left* one.'))
  const page = await open(await device())
  assert.match(await on(page).locator('#ans-exr-three .callout-body').innerText(), /and why\. The left one\./)
})

test('what was typed offline in a tab that was then closed is there when the homework is opened again', { timeout: 60_000 }, async () => {
  const { open, saved } = student()
  const context = await device()
  const page = await open(context)
  await context.setOffline(true)
  await write(page, 'typed offline')
  await sleep(1000)
  await page.close()
  await context.setOffline(false)
  const again = await open(context)
  assert.match(await shown(again), /typed offline/)
  assert.match(await saved(), /typed offline/)
})

test('while the class server is down, typing waits for it and handing in says that it did not happen', { timeout: 60_000 }, async () => {
  const one = student()
  const page = await one.open(await device())
  const status = on(page).locator('.nb-bar > output'), button = on(page).locator('.nb-bar:not(.nb-end-bar) .nb-hand-in')
  let down = true
  await page.route('**/api/classroom/assignments/hw/**', route => down ? route.fulfill({ status: 502, body: 'Bad gateway' }) : route.continue())
  const height = () => on(page).locator('.nb-bar').first().evaluate(bar => Math.round(bar.getBoundingClientRect().height)), before = await height()
  await write(page, 'typed while it was down')
  assert.ok(await until(async () => /^The class server isn’t answering\. Your work is saved on this (phone|device), and goes up when it’s back\.$/.test(await status.innerText())), await status.innerText())
  const bar = await on(page).locator('.nb-bar').first().evaluate(bar => {
    const edge = bar.getBoundingClientRect().right, output = bar.querySelector('output')
    return { wider: document.documentElement.scrollWidth - innerWidth, over: [...bar.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > edge + 1).length, lines: Math.round(output.getBoundingClientRect().height / parseFloat(getComputedStyle(output).lineHeight)) }
  })
  assert.ok(bar.wider <= 0 && !bar.over && bar.lines < 4, `the message does not fit the page: ${JSON.stringify(bar)}`)
  assert.equal(await height(), before, 'the homework moved when the message changed')
  await press(button)
  assert.ok(await until(async () => /^Not handed in\. The class server isn’t answering\./.test(await on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt').innerText())))
  down = false
  assert.ok(await until(async () => (await one.saved()).includes('typed while it was down')), 'it was not sent when the server came back')
  assert.ok(await until(async () => await status.innerText() === 'Saved'), await status.innerText())
  assert.equal(await one.handIns(), 0)
})

test('what somebody else left behind in a shared browser is not added to this homework', { timeout: 60_000 }, async () => {
  const one = student(), two = student()
  const context = await device()
  const page = await one.open(context)
  await context.setOffline(true)
  await write(page, 'private words')
  await sleep(1000)
  await page.close()
  await context.setOffline(false)
  const other = await two.open(context)
  await sleep(1500)
  assert.doesNotMatch(await shown(other), /private words/)
  assert.doesNotMatch(await two.saved(), /private words/)
})

test('after somebody else signs in, in the same tab, neither sees the other’s typing or results, and the first finds theirs again', { timeout: 90_000 }, async () => {
  const one = student(), two = student()
  const context = await device()
  const page = await one.open(context)
  await runCode(page)
  const output = on(page).locator('#ans-exr-two .nb-output')
  assert.ok(await until(async () => /10/.test(await output.innerText()), 45_000))
  let down = true
  await context.route('**/draft/source**', route => down ? route.fulfill({ status: 502, body: '' }) : route.continue())
  await write(page, 'the first student’s words')
  await sleep(1000)
  const reader = await on(page).locator('script[data-reader]').getAttribute('data-reader')
  // Two signs in beside it: the page one left open saves what it has here, and turns into two's.
  const beside = await context.newPage()
  down = false
  await beside.goto(`${origin}/classroom/assignments/hw/draft?classroomToken=${two.token}`)
  if (plain) await beside.goto(`${origin}/classroom/assignments/hw/draft/page`)
  await on(beside).locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 })
  assert.ok(await until(async () => await on(page).locator('script[data-reader]').getAttribute('data-reader').catch(() => reader) !== reader), 'the first student’s page is still open')
  await on(page).locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 })
  await sleep(1500)
  for (const each of [page, beside]) {
    assert.doesNotMatch(await shown(each), /the first student/)
    assert.equal((await on(each).locator('#ans-exr-two .nb-output').innerText()).trim(), 'Run this to see the result here.')
  }
  assert.doesNotMatch(await two.saved(), /the first student/)
  // Whatever the first student's page might still send by then is refused, a hand-in too.
  const sent = await beside.evaluate(async reader => {
    const headers = { 'x-tlda-draft-reader': reader }
    const api = '/api/classroom/assignments/hw'
    return [await fetch(`${api}/mine/upload?pagePath=hw.html`, { method: 'POST', headers, body: 'x' }), await fetch(`${api}/draft/source`, { headers }), await fetch(`${api}/mine`, { headers })].map(({ status }) => status)
  }, reader)
  assert.deepEqual([sent, await two.handIns()], [[409, 409, 409], 0])
  await beside.close()
  // And as one again.
  await page.goto(`${origin}/classroom/assignments/hw/draft?classroomToken=${one.token}`)
  if (plain) await page.goto(`${origin}/classroom/assignments/hw/draft/page`)
  assert.ok(await until(async () => (await one.saved()).includes('the first student’s words')), 'what one typed is gone')
  await on(page).locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 })
  assert.ok(await until(async () => /10/.test(await output.innerText())), 'the result is gone')
  // Signed out, the page stops showing any of it, and opens again once, however slowly.
  // A new page that takes longer to come than the old one waits between its looks at the server.
  let opened = 0
  await context.route(plain ? /\/draft\/page/ : /\/draft(\?.*)?$/, async route => {
    opened++
    await sleep(6000)
    await route.continue().catch(() => {})
  })
  await context.clearCookies()
  await page.locator('#tlda-homework-cover').waitFor({ timeout: 8000 })
  assert.ok(await until(async () => !(await page.content().catch(() => 'data-reader')).includes('data-reader') && !await on(page).locator('#ans-exr-one').count().catch(() => 0)), 'the homework still shows after signing out')
  assert.ok(await until(() => opened > 0), 'it was not opened again')
  await sleep(7000)
  assert.equal(opened, 1, `it was opened ${opened} times`)
})

test('an open homework goes away when an instructor, or a student of another class, signs in beside it, and keeps what was not sent', { timeout: 90_000 }, async () => {
  backend.store.upsertCourse({ id: 'baking', title: 'Baking', preferredName: 'Instructor' })
  const others = { instructor: 'i'.repeat(64), 'student of another class': 'o'.repeat(64) }
  backend.store.registerInstructor({ courseId: 'gardening', displayName: 'Fern', universityLogin: 'fern', token: others.instructor })
  backend.store.upsertStudent({ id: 'baking:oat', courseId: 'baking', displayName: 'Oat', enrollmentToken: others['student of another class'] })
  await Promise.all(Object.entries(others).map(async ([who, token]) => {
    const one = student(), context = await device()
    const page = await one.open(context)
    let down = true
    await context.route('**/draft/source**', route => down && route.request().method() === 'PUT' ? route.fulfill({ status: 502, body: '' }) : route.continue())
    await write(page, `unsent, before the ${who}`)
    await sleep(800)
    // The server is back, and somebody else is signed in.
    down = false
    const [cookie] = (await context.cookies()).filter(({ value }) => value.includes(one.token))
    await context.addCookies([{ ...cookie, value: cookie.value.replace(one.token, token) }])
    assert.ok(await until(async () => !(await on(page).locator('body').innerText().catch(() => 'not yet')).includes('unsent') && !(await page.locator('body').innerText().catch(() => 'unsent')).includes('unsent'), 15_000), `the ${who} can still read it`)
    await context.addCookies([cookie])
    await page.goto(`${origin}/classroom/assignments/hw/draft${plain ? '/page' : ''}`)
    assert.ok(await until(async () => (await one.saved()).includes(`unsent, before the ${who}`)), 'what was not sent is gone')
    // Somebody else signs in just as the homework opens: what this laptop kept is never shown.
    await on(page).locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 })
    let asked = false
    await context.route('**/draft/source**', async route => {
      if (!asked) { asked = true; await context.addCookies([{ ...cookie, value: cookie.value.replace(one.token, token) }]) }
      await route.continue().catch(() => {})
    })
    await page.reload({ waitUntil: 'commit' })
    for (const end = Date.now() + 6000; Date.now() < end; await sleep(60)) {
      assert.doesNotMatch(await on(page).locator('body').innerText({ timeout: 50 }).catch(() => ''), /unsent/, `the ${who} saw it while it opened`)
    }
    assert.ok(asked)
  }))
})

test('where the browser can keep nothing, a homework whose student has gone is covered, and saves when they are back', { timeout: 90_000 }, async () => {
  const two = student()
  await Promise.all(['refuses', 'never finishes'].map(async how => {
    const one = student(), context = await device(), page = await one.open(context)
    let down = true
    await context.route('**/draft/source**', route => down && route.request().method() === 'PUT' ? route.fulfill({ status: 502, body: '' }) : route.continue())
    await on(page).locator('body').evaluate((_, how) => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (...args) {
        if (how === 'refuses') throw new DOMException('The disk is full.', 'QuotaExceededError')
        const request = put.apply(this, args)
        Object.defineProperty(this.transaction, 'oncomplete', { set() {} })
        return request
      }
    }, how)
    // One of the first student's own polls is answered, but the answer is slow to come.
    let answerOld, held = null
    await context.route('**/draft/source?since=**', async route => {
      if (held) return route.fallback()
      held = new Promise(resolve => { answerOld = resolve })
      const response = await route.fetch()
      await held
      await route.fulfill({ response }).catch(() => {})
    })
    assert.ok(await until(() => Boolean(held), 8000), 'the page never polled')
    await write(page, `the only copy, storage ${how}`)
    await sleep(800)
    const [cookie] = (await context.cookies()).filter(({ value }) => value.includes(one.token))
    await context.addCookies([{ ...cookie, value: cookie.value.replace(one.token, two.token) }])
    down = false
    const sheet = page.locator('#tlda-homework-cover')
    await sheet.waitFor({ timeout: 8000 })
    const { width, height } = page.viewportSize()
    assert.deepEqual(await sheet.boundingBox(), { x: 0, y: 0, width, height })
    assert.equal(await page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2).closest('#tlda-homework-cover') !== null), true)
    assert.ok(await until(async () => /Don’t close this tab/.test(await sheet.innerText())), await sheet.innerText())
    assert.doesNotMatch(await two.saved(), /the only copy/)
    answerOld()
    for (const end = Date.now() + 1500; Date.now() < end; await sleep(40)) assert.ok(await sheet.isVisible(), 'an old answer took the cover off')
    await sleep(5000)
    assert.ok(await sheet.isVisible(), 'it was shown again to somebody else')
    await context.addCookies([cookie])
    assert.ok(await until(async () => (await one.saved()).includes(`the only copy, storage ${how}`), 15_000), 'the only copy is gone')
    assert.ok(await until(async () => await sheet.count() === 0), 'it is still covered')
    assert.match(await shown(page), /the only copy/)
  }))
})

test('somebody who had begun a homework is told which exercise was corrected, and their own copy stays as it was', { timeout: 90_000 }, async () => {
  const before = student(), after = student(), context = await device(), page = await before.open(context)
  await write(page, 'begun before the correction')
  assert.ok(await until(async () => (await before.saved()).includes('begun before')))
  const book = join(dir, 'pub/static/book/homework'), zip = join(book, 'handouts/hw-handout.zip'), posted = join(book, 'hw.html')
  const said = page => on(page).locator('.nb-corrected')
  const open = async page => { await page.reload(); await on(page).locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 }); await sleep(500) }
  await open(page)
  assert.equal(await said(page).count(), 0)
  try {
    // Posted again with only its header changed, it has not been corrected.
    writeFileSync(zip, zipSync({ ...handout, 'hw/hw.qmd': strToU8(qmd.replace('title: Homework', 'title: Homework 0')) }))
    await open(page)
    assert.equal(await said(page).count(), 0)
    // The day its files came, and not the day somebody first opens it.
    const arrived = new Date(Math.floor(Date.now() / 1000) * 1000 - 3 * 86_400_000), day = arrived.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })
    const correct = (...changes) => { const now = text => changes.reduce((text, [from, to]) => text.replace(from, to), text); writeFileSync(zip, zipSync({ ...handout, 'hw/hw.qmd': strToU8(now(qmd)) })); utimesSync(zip, arrived, arrived); writeFileSync(posted, now(html)) }
    const notice = (plain ? on(page) : page).locator('.nb-notice')
    assert.equal(await notice.count(), 0)
    correct(['Compute.', 'Compute the mean.'])
    // A page that was open all along is told, and nothing on it moves. Two ask for the day at once.
    await notice.filter({ hasText: 'This homework was corrected. Your work is saved.' }).getByRole('button', { name: 'Reload' }).waitFor({ timeout: 12_000 })
    const asked = await Promise.all(Array.from({ length: 6 }, async () => (await (await fetch(`${origin}/api/classroom/assignments/hw/draft/source`, { headers: { 'x-tlda-student-token': before.token } })).json()).corrected?.at))
    assert.deepEqual(new Set(asked), new Set([arrived.toISOString()]))
    const place = async () => (await on(page).locator('#ans-exr-one').boundingBox()).y
    const was = await place()
    await Promise.all([page.waitForEvent('load'), notice.getByRole('button', { name: 'Reload' }).click()])
    await on(page).locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 }); await sleep(500)
    assert.ok(await until(async () => Math.abs(await place() - was) < 60), `the answer was at ${was} and is at ${await place()} after the reload`)
    assert.deepEqual(await said(page).allInnerTexts(), [`Exercise 36.2 was corrected on ${day}, after you started. See it`, `Corrected on ${day}, after you started.`])
    assert.match(await on(page).locator('#exr-two').innerText(), /Compute the mean\./, 'the corrected question is not on the page')
    assert.ok((await before.saved()).includes('begun before') && !(await before.saved()).includes('Compute the mean.'), 'their own file was changed')
    assert.equal(await said(await after.open(await device())).count(), 0, 'somebody who begins now is told of it too')
    await said(page).first().getByRole('button').click()
    await open(page)
    assert.equal(await said(page).count(), 0, 'it is said again after they looked')
    // What is not saved yet is not said to be, and cannot be reloaded away.
    let down = true
    await context.route('**/draft/source', route => down && route.request().method() === 'PUT' ? route.fulfill({ status: 502, body: '' }) : route.continue())
    await write(page, ' and after it')
    correct(['Compute.', 'Compute the median.'])
    // An unsaved page asks nothing else of the server until its work is in.
    await sleep(6000)
    assert.equal(await notice.getByRole('button', { name: 'Reload' }).count(), 0)
    down = false
    await notice.filter({ hasText: 'Your work is saved.' }).getByRole('button', { name: 'Reload' }).waitFor({ timeout: 20_000 })
    assert.ok((await before.saved()).includes('and after it'))
    // Typed after the button came, and not taken by the server: pressing it keeps the page, and says why.
    down = true
    await write(page, ' and at the last moment')
    await page.evaluate(() => { window.stillThisPage = true })
    await notice.getByRole('button', { name: 'Reload' }).click()
    await notice.filter({ hasText: 'The class server isn’t answering.' }).waitFor({ timeout: 20_000 })
    assert.equal(await notice.getByRole('button', { name: 'Reload' }).count(), 0)
    assert.equal(await page.evaluate(() => window.stillThisPage), true, 'it reloaded with work that was not saved')
    assert.match(await on(page).locator('#ans-exr-one').innerText(), /and at the last moment/)
    down = false
    await notice.filter({ hasText: 'Your work is saved.' }).waitFor({ timeout: 20_000 })
    assert.ok((await before.saved()).includes('and at the last moment'))
    // Code they were given to start from is theirs, so the posted one is a page of its own.
    correct(['Compute.', 'Compute the mean.'], ['double(mean(beds$size))', 'double(median(beds$size))'])
    await open(page)
    assert.match((await said(page).allInnerTexts())[1], /What you were given to start from changed, too\. See it as posted/)
    const [corrected] = await Promise.all([context.waitForEvent('page'), said(page).first().getByRole('link').click()])
    await corrected.waitForLoadState()
    assert.equal(new URL(corrected.url()).hash, '#exr-two')
    assert.match(await corrected.locator('#exr-two').innerText(), /Compute the mean\./)
    assert.equal(await corrected.locator('.nb-bar, .cm-content').count(), 0, 'the posted page can be typed on')
    // Code that loads the data, and the data: what they run is what they began with, so they are told.
    writeFileSync(zip, zipSync({ ...handout, 'hw/hw.qmd': strToU8(qmd.replace('beds <- read.csv("data/beds.csv")', 'beds <- 10 * read.csv("data/beds.csv")')), 'hw/data/beds.csv': strToU8('size\n40\n60\n') }))
    utimesSync(zip, arrived, arrived)
    await open(page)
    assert.deepEqual(await said(page).allInnerTexts(), [`The code at the start and the data in beds.csv were corrected on ${day}, after you started. Yours still runs the old code and data. See it as posted`])
    await runCode(page)
    const output = on(page).locator('#ans-exr-two .nb-output')
    assert.ok(await until(async () => /\[1\]/.test(await output.innerText()), 45_000))
    assert.match(await output.innerText(), /\[1\] 10\b/, 'it does not run what it says it runs')
  } finally { writeFileSync(zip, zipSync(handout)); writeFileSync(posted, html) }
})

test('code in an answer finds what the homework defined above it, and its data', { timeout: 60_000 }, async () => {
  const page = await student().open(await device())
  const answer = on(page).locator('#ans-exr-two')
  await runCode(page)
  const output = answer.locator('.nb-output')
  assert.ok(await until(async () => /\S/.test(await output.innerText()), 45_000), 'the code printed nothing')
  assert.equal((await output.innerText()).trim(), '[1] 10')
})

test('handing in from the website sends the answers as they read, and what was handed in stays as it was', { timeout: 60_000 }, async () => {
  const one = student()
  const page = await one.open(await device())
  await write(page, 'The spread is $\\hat\\sigma$ <b>bold</b>.')
  await runCode(page)
  assert.ok(await until(async () => /10/.test(await on(page).locator('#ans-exr-two .nb-output').innerText()), 45_000))
  await press(on(page).locator('.nb-bar:not(.nb-end-bar) .nb-hand-in'))
  const receipt = on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt')
  assert.ok(await until(async () => /^Handed in .*See what you handed in$/.test(await receipt.innerText())), await receipt.innerText())
  await backToWork(page)
  await write(page, ' Typed afterwards.')
  assert.ok(await until(async () => (await one.saved()).includes('Typed afterwards')))

  const [handedIn] = await Promise.all([page.context().waitForEvent('page'), press(receipt.locator('a'))])
  await handedIn.waitForLoadState()
  const answer = handedIn.locator('#ans-exr-one')
  assert.match(await answer.innerText(), /The spread is .*<b>bold<\/b>/s)
  assert.equal(await answer.locator('math').count(), 1)
  assert.doesNotMatch(await answer.innerText(), /Typed afterwards/)
  const code = await handedIn.locator('#ans-exr-two').innerText()
  assert.match(code, /double\(mean\(beds\$size\)\)[^]*\[1\] 10/)
  assert.equal(await handedIn.locator('.cm-content, .nb-ui, script[data-api-base]').count(), 0, 'it can still be edited')

  await page.reload()
  assert.ok(await until(async () => /Handed in/.test(await receipt.innerText())), 'the receipt is gone after a reload')
})

test('a photo added on the page is in its answer, in the downloaded ZIP, and in what is handed in', { timeout: 60_000 }, async () => {
  const one = student()
  const page = await one.open(await device())
  await write(page, 'On paper:')
  // Beside the answer on a phone; in the corner of the screen, over the canvas, elsewhere.
  const over = size.viewport.width > 600 ? page : on(page)
  await over.locator('.nb-plus[aria-label="Insert"]:visible').first().click()
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), over.getByRole('button', { name: 'Choose photo or PDF' }).click()])
  await chooser.setFiles({ name: 'beds on paper.png', mimeType: 'image/png', buffer: picture })
  assert.ok(await until(async () => /!\[[^\]]*\]\([^)]+\)/.test(await one.saved())), await one.saved())
  const [, name] = /!\[[^\]]*\]\(<?([^)>]+)>?\)/.exec(await one.saved())
  const picture1 = on(page).locator('#ans-exr-one img')
  assert.ok(await until(async () => await picture1.evaluate(image => image.naturalWidth) === 1), 'the photo does not show in the answer')
  // Undo takes out the photo and leaves what was written; it can be added again from the panel.
  await press(on(page).locator('.nb-bar button[aria-label="Undo"]'))
  assert.ok(await until(async () => !(await one.saved()).includes(name) && /On paper:/.test(await one.saved())), await one.saved())
  await on(page).locator('#ans-exr-one .nb-piece').first().click()
  await over.locator('.nb-plus[aria-label="Insert"]:visible').first().click()
  await over.getByRole('button', { name: /^Insert Photo/ }).click()
  assert.ok(await until(async () => (await one.saved()).includes(name)))
  const menu = on(page).locator('.nb-bar .nb-menu > summary')
  await press(menu)
  const [download] = await Promise.all([page.waitForEvent('download'), on(page).getByRole('button', { name: 'Download .zip' }).click()])
  const files = unzipSync(readFileSync(await download.path()))
  const qmd = Object.keys(files).find(file => file.endsWith('.qmd'))
  assert.ok(strFromU8(files[qmd]).includes(name), 'the .qmd in the ZIP does not show the photo')
  const photo = files[qmd.slice(0, qmd.lastIndexOf('/') + 1) + decodeURI(name)]
  assert.ok(photo?.length, `${name} is not in the ZIP: ${Object.keys(files)}`)
  await press(on(page).locator('.nb-bar:not(.nb-end-bar) .nb-hand-in'))
  const receipt = on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt')
  assert.ok(await until(async () => /^Handed in/.test(await receipt.innerText())), await receipt.innerText())
  const [handedIn] = await Promise.all([page.context().waitForEvent('page'), press(receipt.locator('a'))])
  await handedIn.waitForLoadState()
  assert.equal(await handedIn.locator('#ans-exr-one img').evaluate(image => image.naturalWidth), 1)
})

test('Run is where a hand finds it: straight across from the code, or after a tap on it, in the homework’s own code too', { timeout: 60_000 }, async () => {
  const one = student()
  await one.editor(source => source.replace('```{r}\n#| label: cell-two', 'Words above the code.\n\n```{r}\n#| label: cell-two'))
  const context = await device()
  // The homework's own code, which this page shows and the others do not.
  const shown = `<div class="cell"><div class="sourceCode cell-code"><pre class="sourceCode r"><code class="sourceCode r">beds &lt;- read.csv("data/beds.csv")</code></pre></div></div><div id="exr-two" `
  await context.route(/\/draft\/page(?:$|[/?])/, async route => {
    const response = await route.fetch()
    if (!/html/.test(response.headers()['content-type'])) return route.fulfill({ response })
    await route.fulfill({ response, body: (await response.text()).replace('<div id="exr-two" ', () => shown) })
  })
  const page = await one.open(context)
  assert.equal(await on(page).locator('.nb-cell[data-locked] .nb-code:visible').count(), 1)
  const given = on(page).locator('.nb-cell[data-locked]:has(.nb-code:visible)').first(), own = on(page).locator('#ans-exr-two .nb-cell')
  for (const cell of [given, own]) {
    const run = cell.locator('button[aria-label="Run"]'), code = cell.locator('.nb-code').last()
    await bring(cell)
    if (size.hasTouch) await press(code)
    else {
      await page.mouse.move(2, 2)
      const from = await code.boundingBox(), to = await run.boundingBox()
      await page.mouse.move(from.x + 60, from.y + from.height / 2)
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 30 })
    }
    assert.ok(await until(() => run.evaluate(button => {
      const { x, y, width, height } = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2)) && getComputedStyle(button.parentElement).opacity === '1'
    }), 3000), 'Run is not under the pointer')
  }
  if (size.hasTouch) return
  // The gap above a chunk is still where new text goes.
  const code = await own.locator('.nb-code').last().boundingBox()
  await page.mouse.move(code.x + 60, code.y + 5)
  await page.mouse.move(code.x + 60, code.y - 12, { steps: 5 })
  await page.mouse.down()
  await page.mouse.up()
  await on(page).locator('#ans-exr-two .cm-content').waitFor({ timeout: 5000 })
  await page.keyboard.type('More of them.')
  assert.ok(await until(async () => /Words above the code\.\n\nMore of them\.\n\n```\{r\}\n#\| label: cell-two/.test(await one.saved())), await one.saved())
})

test('a plot goes into its answer at a press, and into the Library with it', { timeout: 90_000 }, async () => {
  const one = student()
  await one.editor(source => source.replace(/(#ans-exr-two [^]*?```\{r\}\n)[^]*?\n```/, '$1plot(1:3)\n```'))
  const page = await one.open(await device())
  await runCode(page)
  const plot = on(page).locator('#ans-exr-two .nb-result-plot')
  await plot.waitFor({ timeout: 45_000 })
  await bring(plot)
  if (!size.hasTouch) await plot.hover()
  await plot.getByRole('button', { name: 'Put in answer' }).click()
  assert.ok(await until(async () => /#ans-exr-two [^]*?```\n\n!\[[^\]]*\]\(photos\/two-plot-01\.\w+\)[^]*?\n:::/.test(await one.saved())), await one.saved())
  await on(page).locator('#ans-exr-two .nb-image img').waitFor()
})

test('handing in says what is missing and asks nothing, and a lost answer is not a second hand-in', { timeout: 60_000 }, async () => {
  const one = student()
  const page = await one.open(await device())
  const button = on(page).locator('.nb-bar:not(.nb-end-bar) .nb-hand-in')
  const { width } = page.viewportSize()
  const [here, saved] = [await button.boundingBox(), await on(page).locator('.nb-bar > output').boundingBox()]
  assert.ok(here.x + here.width <= width && Math.abs(here.y + here.height / 2 - saved.y - saved.height / 2) < 4, 'Hand in is not on the screen beside how the work is saved')
  assert.equal(await on(page).getByRole('button', { name: 'Vim keys' }).count(), width > 600 ? 1 : 0)
  await press(button)
  // It asks nothing: it hands in, and says what it noticed.
  const notes = page.locator('.nb-review-notes')
  assert.ok(await until(async () => await one.handIns() === 1), 'it was not handed in')
  // What came with the homework is no answer, and is nothing the student should have run.
  const all = '3 without an answer: question 1, 36.2, 36.3'
  const said = async () => { if (width <= 600) { assert.equal((await notes.innerText()).trim(), '3 without an answer'); await notes.locator('summary').click() } return (await notes.locator('p').allInnerTexts()).join('\n') }
  assert.ok(await until(() => notes.isVisible()))
  assert.equal(await said(), all)
  assert.match(await page.locator('.nb-review-bar').innerText(), /Handed in \d+:\d\d [AP]M\s+Hand in again/)
  assert.equal(await on(page).locator('#ans-exr-one .callout-body').innerText(), 'No answer')
  await backToWork(page)
  // Review says the same before, and its links go there.
  await press(on(page).locator('.nb-bar:not(.nb-end-bar) .nb-review'))
  await notes.waitFor()
  assert.equal(await said(), all)
  await notes.getByRole('link', { name: '36.2' }).click()
  if (width <= 600) assert.equal(await notes.getByRole('link').first().isVisible(), false)
  const below = async () => (await on(page).locator('#exr-two').boundingBox()).y - (await page.locator('.nb-review-bar').boundingBox()).height
  if (!plain) assert.ok(await until(async () => Math.abs(await below() - 12) < 6), `question 2 is at ${await below()}`)
  await backToWork(page)

  // The same files again would be the same hand-in.
  await write(page, 'First words.')
  await page.keyboard.press('Escape')
  let uploads = 0
  await page.route('**/mine/upload**', async route => {
    if (uploads++) return route.continue()
    await route.fetch()
    return route.abort()
  })
  await press(button)
  assert.ok(await until(async () => uploads === 2 && /^Handed in/.test(await on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt').innerText())), await on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt').innerText())
  assert.equal(await one.handIns(), 2)
  // The bar after the last answer says the same, and its button hands in as well.
  const end = on(page).locator('.nb-end-bar')
  await backToWork(page)
  assert.match(await end.innerText(), /Saved[^]*Review[^]*Hand in[^]*Handed in/)
  assert.ok(await end.evaluate(node => Boolean(document.querySelector('#ans-exr-three').compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)))
  await write(page, 'Changed since.')
  await page.keyboard.press('Escape')
  assert.ok(await until(async () => /Changed since/.test(await one.saved())))
  await one.editor(source => source.replace('double(mean(beds$size))', 'double(max(beds$size))'))
  assert.ok(await until(async () => /max/.test(await on(page).locator('#ans-exr-two .nb-code').first().innerText())))
  await press(end.getByRole('button', { name: 'Hand in' }))
  assert.ok(await until(async () => await one.handIns() === 3), 'the button at the end did nothing')
  await notes.waitFor()
  if (width <= 600) { assert.equal((await notes.innerText()).trim(), '1 without an answer · 1 not run'); await notes.locator('summary').click() }
  assert.deepEqual(await notes.locator('p').allInnerTexts(), ['1 without an answer: 36.3', '1 not run: 36.2'])
})

test('a hand-in repeated after its answer was lost does not take the place of a later one, or of its mark', { timeout: 60_000 }, async () => {
  const one = student()
  const context = await device()
  // What the page asks when it opens is answered only after the student has handed in.
  let answerLate
  const late = new Promise(resolve => { answerLate = resolve })
  let asked = 0
  await context.route('**/hw/mine', async route => { asked++; await late; await route.fulfill({ json: { submittedAt: '2020-01-01T12:00:00Z' } }) })
  const page = await one.open(context)
  let uploads = 0, later
  await page.route('**/mine/upload**', async route => {
    if (uploads++) return route.continue()
    await route.fetch()
    const sent = await fetch(`${origin}/api/classroom/assignments/hw/mine/upload?pagePath=hw.html`, {
      method: 'POST', headers: { 'x-tlda-student-token': one.token }, body: zipSync({ 'hw.html': strToU8('<div id="ans-exr-one">From another device.</div>') }) })
    later = await sent.json()
    backend.store.setStatus('hw', later.studentId, 'graded')
    return route.abort()
  })
  await press(on(page).locator('.nb-bar:not(.nb-end-bar) .nb-hand-in'))
  const receipt = on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt')
  assert.ok(await until(async () => /^Handed in/.test(await receipt.innerText())), await receipt.innerText())
  const now = backend.store.getSubmission('hw', later.studentId)
  assert.deepEqual([uploads, now.handIns.length, now.archiveFile, now.gradingStatus], [2, 2, later.archiveFile, 'graded'])
  answerLate()
  await sleep(800)
  assert.ok(asked, 'the page never asked for the last hand-in')
  assert.doesNotMatch(await receipt.innerText(), /2020/)
  // Pressing it again is a new hand-in.
  await backToWork(page)
  await press(on(page).locator('.nb-bar:not(.nb-end-bar) .nb-hand-in'))
  assert.ok(await until(async () => await one.handIns() === 3), 'handing in again on purpose did nothing')
})

test('a hand-in sent again by itself after its answer was lost does not come back over a newer one from another tab', { timeout: 60_000 }, async () => {
  const one = student()
  const first = await one.open(await device()), second = await one.open(await device())
  const receipt = page => on(page).locator('.nb-receipt').first()
  const handIn = async page => {
    await press(on(page).getByRole('button', { name: 'Hand in', exact: true }).first())
  }
  await write(first, 'The older answer.')
  assert.ok(await until(async () => /The older answer/.test(await shown(second))))
  let uploads = 0, letGo
  const newerIsIn = new Promise(resolve => { letGo = resolve })
  await first.route('**/mine/upload**', async route => {
    if (uploads++) { await newerIsIn; return route.continue() }
    await route.fetch()
    return route.abort()
  })
  await handIn(first)
  assert.ok(await until(() => uploads === 2), 'it is sent again')
  await write(second, ' And the newer one.')
  assert.ok(await until(async () => /And the newer one/.test(await one.saved())))
  await handIn(second)
  assert.ok(await until(async () => /^Handed in/.test(await receipt(second).innerText())))
  const latest = async () => (await fetch(`${origin}/api/classroom/assignments/hw/mine`, { headers: { 'x-tlda-student-token': one.token } })).json()
  const newer = await latest()
  letGo()
  assert.ok(await until(async () => /^Handed in/.test(await receipt(first).innerText())))
  const now = await latest()
  assert.deepEqual([now.archiveFile, now.handIns.length], [newer.archiveFile, 2])
})

test('a result shows on the student’s other device, open already or opened later, and changed code says to run it again', { timeout: 120_000 }, async () => {
  const one = student()
  const output = page => on(page).locator('#ans-exr-two .nb-output')
  const says = async (page, text, ms) => assert.ok(await until(async () => (await output(page).innerText()).trim() === text, ms), await output(page).innerText())
  const laptop = await one.open(await device())
  const tablet = await one.open(await device())
  await says(laptop, 'Run this to see the result here.')
  await says(tablet, 'Run this to see the result here.')
  await runCode(laptop)
  await says(laptop, '[1] 10', 45_000)
  await says(tablet, '[1] 10')
  const phone = await one.open(await device())
  await says(phone, '[1] 10')
  await one.editor(text => text.replace('double(mean(beds$size))', 'max(beds$size)'))
  for (const page of [laptop, tablet, phone]) await says(page, 'This code has changed since it was run. Run it again to see the result.')
  await runCode(tablet)
  await says(tablet, '[1] 6', 45_000)
  await says(laptop, '[1] 6')
})

test('the homework is on the canvas: it moves off to the side, can be drawn beside, and keeps what is being typed on screen', { timeout: 60_000, skip: canvasOnly }, async () => {
  const one = student()
  const page = await one.open(await device())
  const { width, height } = page.viewportSize()
  // The same homework off to one side, where there is room to draw.
  const aside = async page => {
    const start = await page.locator('.classroom-reader iframe').boundingBox()
    await on(page).locator('body').evaluate((body, by) => body.dispatchEvent(new WheelEvent('wheel', { deltaX: by, bubbles: true, cancelable: true })), -width / 2)
    assert.ok(await until(async () => Math.abs((await page.locator('.classroom-reader iframe').boundingBox()).x - start.x - width / 2) < 2), 'it does not go off to the side')
  }
  await aside(page)

  // The keyboard's own shortcut picks the pen up; the empty side is what is drawn on.
  await page.mouse.click(width / 2 - 20, height / 2)
  await page.keyboard.press('d')
  await page.mouse.move(width / 2 - 60, height / 2)
  await page.mouse.down()
  for (let i = 1; i < 8; i++) await page.mouse.move(width / 2 - 60 + i * 5, height / 2 + i * 6)
  await page.mouse.up()
  await page.keyboard.press('v')
  const ink = page => page.locator('.tl-shape[data-shape-type="draw"]').count()
  assert.equal(await ink(page), 1, 'nothing was drawn')
  const place = () => page.locator('.classroom-reader iframe').boundingBox()
  const left = await place()
  await sleep(1000)
  await page.reload()
  await on(page).locator('html[data-tlda-notebook="ready"]').waitFor()
  assert.ok(await until(async () => { const now = await place(); return Math.abs(now.x - left.x) < 2 && Math.abs(now.y - left.y) < 2 }), `it was at ${left.x}, ${left.y} and came back at ${(await place()).x}, ${(await place()).y}`)
  assert.ok(await until(async () => await ink(page) === 1), 'the drawing is gone after a reload')
  const other = await one.open(await device())
  await aside(other)
  assert.ok(await until(async () => await ink(other) === 1), 'the drawing is not on the other device')

  // A click just after the page was moved is a click on what is there.
  const empty = on(other).locator('#ans-exr-one .nb-empty')
  for (const by of [40, -40, 40, -40]) {
    await empty.evaluate((node, deltaY) => node.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true })), by)
    await sleep(30)
    const { x, y } = await empty.boundingBox()
    await other.mouse.click(x + 12, y + 30)
    await on(other).locator('#ans-exr-one .cm-content').waitFor({ timeout: 3000 })
    await other.keyboard.press('Escape')
    await empty.waitFor()
  }
  await write(other, '')
  for (let line = 0; line < 50; line++) { await other.keyboard.type('more', { delay: 4 }); await other.keyboard.press('Enter'); await other.keyboard.press('Enter') }
  const caret = () => on(other).locator('.cm-content').evaluate(() => {
    const { focusNode: at } = document.getSelection(), node = (at.nodeType === 3 ? at.parentElement : at).closest('.cm-line')
    const box = window.frameElement.getBoundingClientRect()
    return box.top + node.getBoundingClientRect().bottom * box.width / window.frameElement.offsetWidth
  })
  assert.ok(await until(async () => { const at = await caret(); return at > 0 && at < other.viewportSize().height }), `the caret is at ${await caret()} of ${other.viewportSize().height}`)
  // Nothing asked for while the typing was too fast for the canvas comes after, and moves the page past it.
  await sleep(2500)
  assert.ok(await caret() > 0 && await caret() < other.viewportSize().height, `the caret went to ${await caret()} of ${other.viewportSize().height}`)
  // An open answer that nobody is typing in has nothing that is drawn over and over.
  assert.deepEqual(await on(other).locator('body').evaluate(() => document.getAnimations().filter(({ playState, effect }) => playState === 'running' && effect.getTiming().iterations === Infinity).map(({ animationName }) => animationName)), [])
  // Down here the bar is out of sight. Hand in has come along where there is room, and on a phone covers nothing.
  const corner = other.locator('.nb-hand-in-corner').getByRole('button', { name: 'Hand in' })
  if (width > 600) await corner.waitFor()
  else assert.equal(await corner.isVisible(), false)
})

test('two fingers move the page and one does not, a hand resting by a Pencil does not either, and a phone’s drawing tools wait to be asked for',
  { timeout: 60_000, skip: canvasOnly || !size.hasTouch && 'by touch only' || (process.env.TLDA_TEST_BROWSER === 'webkit' && 'only Chromium can be sent a Pencil') }, async () => {
  const page = await student().open(await device())
  const { width, height } = page.viewportSize()
  const input = await page.context().newCDPSession(page)
  const touch = async (from, to) => {
    const send = (type, points) => input.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) })
    await send('touchStart', from)
    for (let i = 1; i <= 6; i++) await send('touchMove', from.map(([x, y], k) => [x + (to[k][0] - x) * i / 6, y + (to[k][1] - y) * i / 6]))
    await send('touchEnd', [])
    await sleep(300)
  }
  const top = async () => (await page.locator('.classroom-reader iframe').boundingBox()).y
  const ink = () => page.locator('.tl-shape[data-shape-type="draw"]').count()
  const [x, y] = [width / 2, height / 2], start = await top()
  await touch([[x, y]], [[x, y - 90]])
  assert.equal(await top(), start, 'one finger moved the page')
  await touch([[x - 40, y], [x + 40, y]], [[x - 40, y - 90], [x + 40, y - 90]])
  // The first part of a drag goes to telling it from a pinch.
  assert.ok(await top() - start < -40, `two fingers moved the page by ${await top() - start}`)

  // A Pencil and the hand that holds it are two touches as well, on the page and with a pen picked.
  const pen = (type, x, y) => input.send('Input.dispatchMouseEvent', { type, x, y, pointerType: 'pen', button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
  const strokes = () => page.locator('.tl-shape[data-shape-type="draw"]').count()
  for (const drawing of [false, true]) {
    if (drawing) await (width > 600 ? page.locator('[data-testid="tools.draw"]') : page.getByRole('button', { name: 'Draw', exact: true })).tap()
    const before = await top()
    await pen('mousePressed', x, y)
    // Held still, a Pencil brings out the tools instead, so it moves off at once.
    await pen('mouseMoved', x + 6, y + 2)
    const hand = (type, up) => input.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: x + 60, y: y + 60 - up, id: 0 }, { x: x + 110, y: y + 70 - up, id: 1 }] })
    await hand('touchStart', 0)
    for (let i = 1; i <= 6; i++) { await pen('mouseMoved', x + i * 8, y + i * 3); await hand('touchMove', i * 15) }
    await hand('touchEnd')
    await pen('mouseReleased', x + 48, y + 18)
    await sleep(200)
    assert.equal(await top(), before, `the hand moved the page${drawing ? ' while a pen was drawing' : ''}`)
    if (drawing) assert.ok(await until(async () => await strokes() === 1), 'the pen drew nothing')
    else assert.equal(await strokes(), 0)
  }
  await (width > 600 ? page.locator('[data-testid="tools.select"]') : page.getByRole('button', { name: 'Put the drawing tools away' })).tap()
  await touch([[x - 40, y], [x + 40, y]], [[x - 40, y + 90], [x + 40, y + 90]])
  assert.ok(await top() > start - 60, 'two fingers no longer move the page once the hand is gone')

  const tools = page.locator('[data-testid="tools.draw"]')
  if (width > 600) return
  assert.equal(await tools.count(), 0, 'the tools lie over the words')
  await page.getByRole('button', { name: 'Draw', exact: true }).tap()
  await tools.waitFor()
  await page.getByRole('button', { name: 'Put the drawing tools away' }).tap()
  assert.ok(await until(async () => await tools.count() === 0))
})

test('where tldraw’s license does not cover the address, the homework is a plain page that says there is a drawing', { timeout: 60_000, skip: canvasOnly }, async () => {
  const [key] = /tldraw-\S+/.exec(readFileSync(new URL('../config/deployments/class-site/daemon.yaml', import.meta.url), 'utf8'))
  const one = student()
  const page = await one.open(await device())
  await page.keyboard.press('Escape')
  await page.locator('.studentAnnotationOverlay').first().waitFor({ state: 'attached' })
  // A stroke in the student's own layer, as the canvas saves one.
  await page.mouse.click(page.viewportSize().width / 2, 4)
  await page.keyboard.press('d')
  // On the question, and not in an answer, which would take it.
  const exercise = await on(page).locator('#exr-one').boundingBox(), left = exercise.x + 20, top = exercise.y + 10
  await page.mouse.move(left, top)
  await page.mouse.down()
  for (let i = 1; i < 8; i++) await page.mouse.move(left + i * 8, top + i * 4)
  await page.mouse.up()
  assert.ok(await until(async () => (await (await fetch(`${origin}/api/classroom/assignments/hw/draft/drawing`, { headers: { 'x-tlda-student-token': one.token } })).json()).drawn), 'the drawing was not saved')

  // The real answer of the license code, at addresses it was and was not bought for.
  const visit = async (host, licenseKey, year) => {
    const context = await device()
    const page = await context.newPage()
    if (year) await page.clock.install({ time: new Date(`${year}-01-01`) })
    await context.route('**/*', async route => {
      const asked = route.request(), url = new URL(asked.url())
      if (url.host !== host) return route.abort()
      const answer = await new Promise((resolve, reject) => {
        const sent = request(`${origin}${url.pathname}${url.search}`, { method: asked.method(), headers: { 'x-tlda-student-token': one.token, 'content-type': asked.headers()['content-type'] || '' } }, response => {
          const parts = []
          response.on('data', part => parts.push(part)).on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts) }))
        })
        sent.on('error', reject)
        sent.end(asked.postDataBuffer() ?? undefined)
      }).catch(() => null)
      if (!answer) return route.abort()
      if (answer.status === 302) return route.fulfill({ status: 200, contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(answer.headers.location)})</script>` })
      const { 'content-type': contentType = '' } = answer.headers
      if (contentType.includes('html')) answer.body = Buffer.from(answer.body.toString().replace('"licenseKey":""', `"licenseKey":"${licenseKey}"`))
      return route.fulfill({ status: answer.status, contentType, body: answer.body })
    })
    await page.goto(`https://${host}/classroom/assignments/hw/draft?course=gardening`)
    return page
  }
  await Promise.all([['homework.example', ''], ['homework.example', key], ['pic.cormorant-matrix.ts.net', key, 2033]].map(async ([host, licenseKey, year]) => {
    const page = await visit(host, licenseKey, year)
    await page.locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 })
    await page.getByText('You have a drawing on this homework.').waitFor()
    await page.locator('#ans-exr-one .nb-empty').click()
    await page.locator('#ans-exr-one .cm-content').waitFor()
  }))
  // Where the license holds, the canvas is still there after tldraw would have taken it away.
  const licensed = await visit('pic.cormorant-matrix.ts.net', key)
  await licensed.locator('.classroom-reader iframe').waitFor()
  await sleep(7000)
  assert.equal(await licensed.locator('.classroom-reader iframe').count(), 1)
})

test('the posted page takes answers until the class goes over to its server, and nothing typed there is lost', { timeout: 60_000, skip: plain && 'the same page either way' }, async () => {
  const source = `---\ntitle: Homework\ntlda-classroom-server: "${origin}"\ntlda-classroom-assignment: "hw"\n---\n\n::: {#exr-one .callout-exercise}\nExplain.\n:::\n\n::: {#ans-exr-one .callout-answer}\n:::\n`
  // The publisher gives every page a link to the app, which names the class's server.
  let app = 'https://old.example.test'
  const posted = () => '<!doctype html><title>Homework</title><meta name="viewport" content="width=device-width, initial-scale=1"><main><div id="exr-one" class="callout callout-exercise"><p>Explain.</p></div><div id="ans-exr-one" class="callout callout-answer"><div class="callout-header"><div class="callout-title-container">Answer</div></div><div class="callout-body"></div></div></main>'
    + `<a class="presentation-mode-switch" href="/app.html" data-classroom-server="${app}" hidden>App</a><script type="application/x-quarto-qmd" data-hw-notebook-source>${source}</script><script src="classroom-notebook.js" data-hw-notebook></script>`
  const site = createServer((request, response) => request.url.startsWith('/classroom-notebook.js')
    ? response.writeHead(200, { 'content-type': 'text/javascript' }).end(readFileSync(built('classroom-notebook.js')))
    : response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(posted()))
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve))
  try {
    const page = await (await device()).newPage()
    let down = true
    await page.route(`${origin}/**`, route => down ? route.abort() : route.continue())
    const open = async state => { await page.goto(`http://127.0.0.1:${site.address().port}/hw.html`); await page.locator(`html[data-tlda-notebook="${state}"]`).waitFor() }
    await open('ready')
    await page.locator('#ans-exr-one .nb-empty, #ans-exr-one .nb-piece').first().click()
    await page.locator('.cm-content').waitFor()
    await page.keyboard.type('Typed on the posted page.')
    await page.locator('.nb-plus[aria-label="Insert"]:visible').first().click()
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose photo or PDF' }).click()])
    await chooser.setFiles({ name: 'paper.png', mimeType: 'image/png', buffer: picture })
    await page.locator('#ans-exr-one img').waitFor()
    await sleep(700)
    assert.ok(await until(async () => await page.locator('.nb-bar > output').innerText() === 'Saved in this browser'))
    await open('ready')
    assert.match(await page.locator('#ans-exr-one').innerText(), /Typed on the posted page/)

    // The class goes over, and its server is away for a moment.
    app = origin
    await open('posted')
    assert.match(await page.locator('#exr-one').innerText(), /Explain/)
    assert.equal(await page.locator('#ans-exr-one').isVisible(), false)
    const place = page.locator('.nb-place')
    assert.ok(await until(async () => /The class server isn’t answering\. Your work there is safe\. Try again in a few minutes\./.test(await place.innerText())), await place.innerText())
    down = false
    await open('posted')
    await sleep(500)
    assert.doesNotMatch(await place.innerText(), /isn’t answering/)
    assert.match(await place.innerText(), /You typed answers on this page before/)
    assert.equal(await page.getByRole('link', { name: 'Do this homework' }).getAttribute('href'), `${origin}/classroom/assignments/hw/draft`)
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download them' }).click()])
    const files = unzipSync(readFileSync(await download.path())), names = Object.keys(files)
    const text = strFromU8(files[names.find(name => name.endsWith('.qmd'))])
    const [, photo] = /Typed on the posted page\.[^]*!\[[^\]]*\]\(<?([^)>]+)>?\)/.exec(text) || []
    assert.ok(photo && files[names.find(name => name.endsWith(`/${photo}`))]?.length, `the photo did not come along: ${names}`)
  } finally { site.close() }
})

// Handwriting: a stroke through these points of the page in the frame, from a place in one of its boxes.
async function pickPen(page) {
  await (page.viewportSize().width > 600 ? page.locator('[data-testid="tools.draw"]') : page.getByRole('button', { name: 'Draw', exact: true })).click()
  await sleep(200)
}
async function putPenAway(page) {
  await (page.viewportSize().width > 600 ? page.locator('[data-testid="tools.select"]') : page.getByRole('button', { name: 'Put the drawing tools away' })).click()
  await sleep(200)
}
async function stroke(page, points) {
  await page.mouse.move(...points[0])
  await page.mouse.down()
  for (const point of points.slice(1)) await page.mouse.move(...point, { steps: 4 })
  await page.mouse.up()
}
const inkOn = page => page.locator('.studentAnnotationOverlay .tl-shape[data-shape-type="draw"]')
const pictureIn = (document, id) => new RegExp(`#ans-${id} [^]*?\\n:::`).exec(document)?.[0].match(/photos\/[\w-]+-drawing-\w+\.svg/g) || []

test('a stroke that starts in an answer belongs to it, and is handed in with every other device’s', { timeout: 90_000, skip: canvasOnly }, async () => {
  const one = student()
  const page = await one.open(await device())
  await write(page, 'Typed first.')
  assert.ok(await until(async () => /Typed first/.test(await one.saved())))
  await page.keyboard.press('Escape')
  await bring(on(page).locator('#ans-exr-one'))
  const box = () => on(page).locator('#ans-exr-one').boundingBox()
  const { x, y, width, height } = await box()
  await pickPen(page)
  const from = [x + width * 0.4, y + height * 0.7]
  // Out over the edge of the answer, and a stray mark that starts above it and runs in.
  await stroke(page, [from, [from[0] + 50, from[1] + 20], [from[0] + 90, y + height + 30]])
  assert.ok(await until(async () => await inkOn(page).count() === 1))
  const id = await inkOn(page).evaluate(node => node.id || node.dataset.shapeId)
  const own = page => page.locator(`.studentAnnotationOverlay .tl-shape:is([id="${id}"], [data-shape-id="${id}"])`)
  await stroke(page, [[x + width * 0.7, y - 12], [x + width * 0.75, y + height * 0.5]])
  assert.ok(await until(async () => await inkOn(page).count() === 2), 'the strokes are not on the canvas')
  const first = own(page), drawn = await first.boundingBox()
  assert.ok(await until(async () => pictureIn(await one.saved(), 'exr-one').length === 1 && !/-new\.svg/.test(await one.saved())), await one.saved())
  await sleep(6000)
  const now = await first.boundingBox(), holds = await box()
  assert.ok(Math.abs(now.x - drawn.x) < 2 && Math.abs(now.y - drawn.y) < 2, `the stroke moved by ${now.x - drawn.x}, ${now.y - drawn.y} after it was drawn`)
  assert.ok(holds.y + holds.height >= now.y + now.height - 1, 'the answer does not hold its ink')
  const picture = async () => {
    const [path] = pictureIn(await one.saved(), 'exr-one'), files = await one.files()
    return strFromU8(files[Object.keys(files).find(name => path && name.endsWith(path))] || new Uint8Array())
  }
  const strokesIn = svg => svg.match(/<path d="M[^"]* L/g)?.length || 0
  assert.equal(pictureIn(await one.saved(), 'exr-one').length, 1)
  assert.equal(strokesIn(await picture()), 1, 'the mark that started outside is in the picture')
  assert.equal(pictureIn(await on(page).locator('body').evaluate(() => tldaNotebook.currentText()), 'exr-one').length, 1)

  // Text typed above it moves the ink down with its answer.
  const gap = async page => (await own(page).boundingBox()).y - (await on(page).locator('#ans-exr-one .nb-image').boundingBox()).y
  const apart = await gap(page)
  await putPenAway(page)
  await press(on(page).locator('#ans-exr-one .nb-piece', { hasText: 'Typed first' }), { position: { x: 12, y: 10 } })
  await on(page).locator('#ans-exr-one .cm-content').waitFor()
  await page.keyboard.press('Control+End')
  await page.keyboard.type(' And more.')
  for (let line = 0; line < 4; line++) { await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); await page.keyboard.type('more') }
  assert.ok(await until(async () => (await own(page).boundingBox()).y > now.y + 30), 'the ink stayed behind')
  assert.ok(await until(async () => Math.abs(await gap(page) - apart) < 2), `the ink is ${await gap(page)} into its answer and was ${apart}`)

  // On another device it is in the same answer, and what is drawn there is in the same picture.
  const other = await one.open(await device())
  assert.ok(await until(async () => await inkOn(other).count() === 2), 'the strokes are not on the other device')
  await bring(on(other).locator('#ans-exr-one .nb-image'))
  assert.ok(await until(async () => Math.abs(await gap(other) - apart) < 2), `on the other device it is ${await gap(other)} in, not ${apart}`)
  await pickPen(other)
  const room = await on(other).locator('#ans-exr-one .nb-image').boundingBox()
  await stroke(other, [[room.x + room.width * 0.3, room.y + 12], [room.x + room.width * 0.3 + 40, room.y + 30]])
  assert.ok(await until(async () => strokesIn(await picture()) === 2), 'both devices’ strokes are not in the picture')
  assert.ok(await until(async () => await inkOn(page).count() === 3))

  // Undo takes back a stroke and not the picture, and then the picture when nothing is left of it.
  await other.keyboard.press('ControlOrMeta+z')
  assert.ok(await until(async () => strokesIn(await picture()) === 1), 'undo did not take out one stroke')
  await other.keyboard.press('ControlOrMeta+Shift+z')
  assert.ok(await until(async () => strokesIn(await picture()) === 2), 'redo did not bring it back')

  // A stroke drawn just before handing in is handed in.
  await pickPen(page)
  await bring(on(page).locator('#ans-exr-one .nb-image'))
  const spot = await on(page).locator('#ans-exr-one .nb-image').boundingBox()
  await stroke(page, [[spot.x + 60, spot.y + 14], [spot.x + 100, spot.y + 34]])
  await on(page).locator('.nb-bar:not(.nb-end-bar) .nb-hand-in').evaluate(button => button.click())
  const receipt = on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt')
  assert.ok(await until(async () => /^Handed in/.test(await receipt.innerText()), 20_000), await receipt.innerText())
  const [handedIn] = await Promise.all([page.context().waitForEvent('page'), receipt.locator('a').evaluate(link => link.click())])
  await handedIn.waitForLoadState()
  const shownThere = handedIn.locator('#ans-exr-one img')
  assert.equal(await shownThere.count(), 1)
  assert.ok(await shownThere.evaluate(image => image.naturalWidth) > 40, 'the picture is not there')
  assert.equal(strokesIn(await handedIn.evaluate(async () => (await fetch(document.querySelector('#ans-exr-one img').src)).text())), 3)
})

test('handwriting in an answer with nothing else stays where it is put, through a reload, and goes in and out with a drag', { timeout: 90_000, skip: canvasOnly }, async () => {
  const one = student()
  const page = await one.open(await device())
  const saved = async id => pictureIn(await one.saved(), id)
  const byId = (page, id) => page.locator(`.studentAnnotationOverlay .tl-shape:is([id="${id}"], [data-shape-id="${id}"])`)
  const newest = async (page, known) => (await inkOn(page).evaluateAll(nodes => nodes.map(node => node.id || node.dataset.shapeId))).find(id => !known.includes(id))
  await bring(on(page).locator('#ans-exr-one'))
  const empty = on(page).locator('#ans-exr-one .nb-empty'), { x, y, width, height } = await empty.boundingBox()
  await pickPen(page)
  await stroke(page, [[x + width / 2, y + height / 2], [x + width / 2 + 60, y + height / 2 + 15]])
  assert.ok(await until(async () => await inkOn(page).count() === 1))
  const first = await newest(page, []), put = await byId(page, first).boundingBox()
  assert.ok(await until(async () => (await saved('exr-one')).length === 1))
  await sleep(6000)
  const still = await byId(page, first).boundingBox()
  assert.ok(Math.abs(still.x - put.x) < 2 && Math.abs(still.y - put.y) < 2, `it moved by ${still.x - put.x}, ${still.y - put.y}`)
  // There is still a place to type above it, and the words go above it.
  await putPenAway(page)
  await press(empty, { position: { x: 12, y: 10 } })
  await on(page).locator('#ans-exr-one .cm-content').waitFor()
  await page.keyboard.type('Words above.')
  assert.ok(await until(async () => /#ans-exr-one [^]*?Words above\.\n+!\[\]\(photos\/exr-one-drawing-/.test(await one.saved())), await one.saved())

  // Scratch work carried into an answer is in it, and carried out is not.
  await page.reload()
  await on(page).locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 })
  assert.ok(await until(async () => await inkOn(page).count() === 1), 'the handwriting is gone after a reload')
  await bring(on(page).locator('#ans-exr-three'))
  const three = on(page).locator('#ans-exr-three .callout-body'), question = on(page).locator('#exr-three')
  const [box, above] = [await three.boundingBox(), await question.boundingBox()]
  await pickPen(page)
  const start = [above.x + above.width * 0.6, above.y + above.height / 2]
  await stroke(page, [start, [start[0] + 60, start[1] + 6]])
  assert.ok(await until(async () => await inkOn(page).count() === 2))
  const second = await newest(page, [first])
  await sleep(1500)
  assert.deepEqual(await saved('exr-three'), [], 'scratch work is in an answer')
  await page.locator('[data-testid="tools.select"]').click()
  const carry = async to => {
    const at = await byId(page, second).boundingBox(), from = [at.x + at.width / 2, at.y + at.height / 2]
    await stroke(page, [from])
    await sleep(700) // not a double click
    await stroke(page, [from, [from[0], from[1] + 8], to, [to[0] + 1, to[1]]])
  }
  await carry([box.x + box.width * 0.6, box.y + box.height / 2])
  assert.ok(await until(async () => (await saved('exr-three')).length === 1 && !/-new/.test((await saved('exr-three'))[0])), 'it was not put in the answer')
  const now = await question.boundingBox()
  await carry([now.x + now.width * 0.6, now.y + now.height / 2])
  assert.ok(await until(async () => (await saved('exr-three')).length === 0), 'it is still in the answer')
  assert.equal(await inkOn(page).count(), 2, 'the strokes themselves are gone')

  // The plain page has no canvas, and shows the picture.
  const reader = await (await device()).newPage()
  await reader.goto(`${origin}/classroom/assignments/hw/draft?classroomToken=${one.token}`)
  await reader.goto(`${origin}/classroom/assignments/hw/draft/page`)
  const image = reader.locator('#ans-exr-one img')
  await image.waitFor()
  assert.ok(await until(() => image.evaluate(image => image.naturalWidth > 40)), 'the picture does not show on the plain page')

  // An editor gets it with the homework, and what the editor sends keeps it.
  await one.editor(source => source.replace('Words above.', 'Words above, from the editor.'))
  assert.match(await one.saved(), /from the editor\.[^]*-drawing-/)
  assert.equal((await saved('exr-one')).length, 1)

  // Rubbed out, it is out of the answer.
  await page.keyboard.press('Escape')
  await bring(on(page).locator('#ans-exr-one'))
  const gone = await byId(page, first).boundingBox()
  await stroke(page, [[gone.x + gone.width / 2, gone.y + gone.height / 2]])
  await page.keyboard.press('Delete')
  assert.ok(await until(async () => await inkOn(page).count() === 1), 'it was not rubbed out')
  assert.ok(await until(async () => !/drawing/.test(await one.saved())), await one.saved())
  assert.match(await one.saved(), /from the editor/)
})

test('ink on typed words is handed in with the words, follows them, and fits a phone', { timeout: 90_000, skip: canvasOnly }, async () => {
  const one = student()
  const page = await one.open(await device())
  await write(page, 'This sentence is the wrong one.')
  await page.keyboard.press('Escape')
  const line = page => on(page).locator('#ans-exr-one .nb-piece', { hasText: 'wrong one' })
  await bring(line(page))
  const at = await line(page).boundingBox()
  await pickPen(page)
  await stroke(page, [[at.x + 90, at.y + at.height / 2], [at.x + 200, at.y + at.height / 2 + 2]])
  const picture = async () => {
    const [path] = pictureIn(await one.saved(), 'exr-one'), files = path && await one.files()
    return files ? strFromU8(files[Object.keys(files).find(name => name.endsWith(path))] || new Uint8Array()) : ''
  }
  assert.ok(await until(async () => /wrong one\.<\/text>/.test(await picture())), `the crossed-out words are not in the picture: ${await picture()}`)
  const off = async page => (await inkOn(page).first().boundingBox()).y - (await line(page).boundingBox()).y
  const was = await off(page)
  // Words written above do not leave the ink behind, and changed ones are changed in the picture.
  await putPenAway(page)
  await press(line(page), { position: { x: 20, y: 10 } })
  await on(page).locator('#ans-exr-one .cm-content').waitFor()
  await page.keyboard.press('Control+Home')
  await page.keyboard.type('Something above.\n\nSurely: ')
  await page.keyboard.press('Escape')
  assert.ok(await until(async () => /Surely: This sentence is the wrong one\.<\/text>/.test(await picture())), await picture())
  assert.ok(await until(async () => /Something above\.\n\nSurely: This sentence is the wrong one\.\n\n!\[\]\(photos/.test(await one.saved())), await one.saved())

  // It is in the answer's Library by itself, as it is now, under one name.
  const kept = async () => ((await (await fetch(`${origin}/api/classroom/assignments/hw/draft/library`, { headers: { 'x-tlda-student-token': one.token } })).json()).questions['exr-one']?.photos || []).filter(item => !item.removed)
  const held = await kept()
  assert.deepEqual(held.map(({ name }) => name), ['Handwriting'])
  assert.match(await (await fetch(new URL(held[0].url, origin), { headers: { 'x-tlda-student-token': one.token } })).text(), /Surely: This sentence/)

  // A screen of another size shows it on the same words, or in the picture where it is too wide.
  const other = await one.open(await browser.newContext(size.hasTouch ? { viewport: { width: 1280, height: 800 } } : { ...playwright.devices['iPhone 13'], defaultBrowserType: undefined }))
  await bring(line(other))
  const fits = () => other.evaluate(() => window.visualViewport.scale > 0.95 && document.documentElement.scrollWidth <= window.innerWidth + 1)
  const shownThere = async () => {
    if (await on(other).locator('#ans-exr-one.nb-ink-picture img').evaluate(image => image.naturalWidth > 100).catch(() => false)) return !await inkOn(other).first().isVisible()
    return await inkOn(other).count() === 1 && Math.abs(await off(other) - was) < 30
  }
  assert.ok(await until(async () => await shownThere() && await fits()), `elsewhere the ink is ${await off(other).catch(error => error.message)} from its words`)
  // With the words gone, the ink is only ink.
  await one.editor(source => source.replace('Surely: This sentence is the wrong one.', ''))
  assert.ok(await until(async () => { const svg = await picture(); return /<path d="M/.test(svg) && !/wrong one/.test(svg) }), await picture())
  // On a phone the tools leave the answer clear: one row at the bottom, with what writes in it first.
  if (page.viewportSize().width <= 600) {
    await pickPen(page)
    const row = await page.locator('.tlui-main-toolbar').boundingBox(), all = page.viewportSize()
    assert.ok(row.y > all.height - 110 && row.width >= 260, JSON.stringify(row))
    assert.deepEqual(await page.locator('.tlui-main-toolbar [data-value][data-toolbar-visible="true"]').evaluateAll(nodes => nodes.map(node => node.dataset.value).slice(0, 4)), ['draw', 'highlight', 'eraser', 'undo'])
    const count = await inkOn(page).count()
    await stroke(page, [[200, 300], [240, 310]])
    assert.ok(await until(async () => await inkOn(page).count() === count + 1))
    await page.locator('[data-testid="phone-undo"]').click()
    assert.ok(await until(async () => await inkOn(page).count() === count), 'undo did nothing')
    await putPenAway(page)
  }
  // Rubbed out, it is out of the Library as well.
  await pickPen(page)
  await bring(on(page).locator('#ans-exr-one'))
  await page.locator('[data-testid="tools.select"]').click()
  // It has only just come off its words, and may still be on its way to its own place.
  let left = await inkOn(page).first().boundingBox()
  assert.ok(await until(async () => { const was = left; await sleep(600); left = await inkOn(page).first().boundingBox(); return Math.abs(was.y - left.y) < 1 && Math.abs(was.x - left.x) < 1 }))
  await stroke(page, [[left.x + left.width / 2, left.y + left.height / 2]])
  await page.keyboard.press('Delete')
  assert.ok(await until(async () => await inkOn(page).count() === 0 && (await kept()).length === 0), 'it is still in the Library')
})

test('ink on a plot is handed in with the plot, and is on it again after a reload', { timeout: 90_000, skip: canvasOnly }, async () => {
  const one = student()
  await one.editor(source => source.replace(/(#ans-exr-two [^]*?```\{r\}\n)[^]*?\n```/, '$1plot(1:3)\n```'))
  const page = await one.open(await device())
  await runCode(page)
  const plot = on(page).locator('#ans-exr-two .nb-result-plot img')
  await plot.waitFor({ timeout: 45_000 })
  await bring(plot)
  await pickPen(page)
  const at = await plot.boundingBox(), middle = [at.x + at.width / 2, at.y + at.height / 2]
  for (const side of [0, 1]) await stroke(page, Array.from({ length: 9 }, (_, i) => [middle[0] + (20 + side * 8) * Math.cos(i * Math.PI / 4), middle[1] + 20 * Math.sin(i * Math.PI / 4)]))
  assert.ok(await until(async () => await inkOn(page).count() === 2))
  const picture = async () => {
    const [path] = pictureIn(await one.saved(), 'exr-two'), files = path && await one.files()
    return files ? strFromU8(files[Object.keys(files).find(name => name.endsWith(path))] || new Uint8Array()) : ''
  }
  assert.ok(await until(async () => { const svg = await picture(); return svg.match(/<image /g)?.length === 1 && svg.match(/<path d="M[^"]* L/g)?.length === 2 }), (await picture()).slice(0, 600))
  const off = async () => { const [ink, under] = [await inkOn(page).first().boundingBox(), await plot.boundingBox()]; return [ink.x - under.x, ink.y - under.y] }
  await putPenAway(page)
  const was = await off()
  await page.reload()
  await on(page).locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 20_000 })
  await plot.waitFor({ timeout: 20_000 })
  assert.ok(await until(async () => await inkOn(page).count() === 2 && (await off()).every((by, i) => Math.abs(by - was[i]) < 2)), `it was at ${was} and is at ${await off()}`)
  assert.match(await picture(), /<image /)
})

test('Review shows what goes in and nothing else, in the same place, and Back brings everything back', { timeout: 90_000 }, async () => {
  const one = student()
  const page = await one.open(await device())
  await runCode(page)
  assert.ok(await until(async () => /10/.test(await on(page).locator('#ans-exr-two .nb-output').innerText()), 45_000))
  await write(page, 'What I think.')
  await page.keyboard.press('Escape')
  assert.ok(await until(async () => /What I think/.test(await one.saved())))
  if (!plain) {
    await bring(on(page).locator('#exr-one'))
    const { x, y, width, height } = await on(page).locator('#exr-one').boundingBox()
    await pickPen(page)
    await stroke(page, [[x + width * 0.5, y + height / 2], [x + width * 0.7, y + height / 2 + 4]])
    await putPenAway(page)
    assert.ok(await until(async () => await inkOn(page).count() === 1))
  }
  await bring(on(page).locator('#ans-exr-one'))
  if (plain) await on(page).locator('#exr-one').evaluate(node => node.scrollIntoView({ block: 'start' }))
  const place = () => on(page).locator('#exr-one').boundingBox()
  const was = await place(), bar = page.locator('.nb-review-bar'), shownIn = id => on(page).locator(`#ans-exr-${id} .callout-body`).innerText()
  const look = async () => { await on(page).locator('.nb-review').first().evaluate(button => button.click()); await bar.waitFor() }
  const near = async () => Math.abs((await place()).y - was.y) < 2
  await look()
  assert.match(await bar.innerText(), /Back\s+What you’ll hand in\s+Hand in/)
  assert.equal((await shownIn('one')).trim(), 'What I think.')
  assert.match(await shownIn('two'), /10/)
  assert.ok(await until(near), 'the exercise moved')
  assert.equal(await inkOn(page).isVisible().catch(() => false), false, 'scratch work is shown')
  assert.equal(await page.locator('[data-testid="tools.draw"]:visible, .classroom-draw-tools:visible, .nb-plus:visible').count(), 0, 'there is something to draw or write with')
  await on(page).locator('#ans-exr-one .callout-body').click({ position: { x: 20, y: 8 } })
  await page.keyboard.type('d not this')
  assert.equal(await on(page).locator('.cm-content').count(), 0, 'it can be typed in')
  // Changed elsewhere, it shows that.
  await one.editor(source => source.replace('What I think.', 'What I think now.'))
  assert.ok(await until(async () => (await shownIn('one')).trim() === 'What I think now.'), await shownIn('one'))

  await bar.getByRole('button', { name: 'Back' }).click()
  assert.ok(await until(near), 'Back went somewhere else')
  assert.equal(await on(page).locator('.nb-reviewed').count(), 0)
  if (!plain) assert.ok(await until(async () => await inkOn(page).isVisible()), 'the scratch work is gone')
  assert.ok((await on(page).locator('#ans-exr-two .nb-cell').count()) > 0)
  assert.doesNotMatch(await one.saved(), /not this/)

  // Out of reach of the class server it is what this device has.
  await page.context().setOffline(true)
  await look()
  assert.match(await bar.innerText(), /Saved on this (?:phone|device)\./)
  assert.equal((await shownIn('one')).trim(), 'What I think now.')
  assert.match(await shownIn('two'), /10/)
  await page.context().setOffline(false)
  await bar.getByRole('button', { name: 'Hand in' }).click()
  assert.ok(await until(async () => /Handed in/.test(await bar.innerText()), 20_000), await bar.innerText())
  assert.equal((await shownIn('one')).trim(), 'What I think now.')
  assert.equal(await one.handIns(), 1)
  await bar.getByRole('button', { name: 'Back' }).click()
  await write(page, ' And more.')
  assert.ok(await until(async () => /And more/.test(await one.saved())))
})

test('handing in while the canvas is behind has what was erased and drawn here, and what another device drew', { timeout: 120_000, skip: canvasOnly }, async () => {
  const one = student()
  const context = await device()
  // Only the strokes are held back: the class server answers everything else.
  let held = false
  const sockets = new Set()
  await context.routeWebSocket(url => url.pathname.includes('/sync/'), socket => {
    const server = socket.connectToServer()
    sockets.add(socket)
    socket.onMessage(message => { if (!held) server.send(message) })
    server.onMessage(message => { if (!held) socket.send(message) })
  })
  const release = async () => { held = false; for (const socket of sockets) await socket.close().catch(() => {}); sockets.clear() }
  const page = await one.open(context)
  await write(page, 'Typed first.')
  await page.keyboard.press('Escape')
  await bring(on(page).locator('#ans-exr-one'))
  const draw = async page => {
    await pickPen(page)
    const { x, y, width, height } = await on(page).locator('#ans-exr-one').boundingBox()
    await stroke(page, [[x + width * 0.6, y + height * 0.8], [x + width * 0.6 + 40, y + height * 0.8 + 8]])
    await putPenAway(page)
  }
  const strokesIn = svg => svg.match(/<path d="M[^"]* L/g)?.length || 0
  const atServer = async () => {
    // Both from one download: a stroke that is still arriving gives its picture another name.
    const files = await one.files(), names = Object.keys(files), [path] = pictureIn(strFromU8(files[names.find(name => name.endsWith('.qmd'))]), 'exr-one')
    return path ? strokesIn(strFromU8(files[names.find(name => name.endsWith(path))] || new Uint8Array())) : 0
  }
  const bar = page.locator('.nb-review-bar'), button = name => on(page).locator(`.nb-bar:not(.nb-end-bar) ${name}`).evaluate(node => node.click())
  const inReview = async () => {
    assert.equal(await on(page).locator('#ans-exr-one .nb-reviewed').count(), 1)
    const images = on(page).locator('#ans-exr-one .nb-reviewed img')
    if (!await images.count()) return 0
    return strokesIn(await images.evaluate(async image => (await fetch(image.src)).text()))
  }
  /** Review, then hand in, and say how many strokes each shows; what went in has to agree with itself. */
  const goesIn = async () => {
    await button('.nb-review')
    await bar.waitFor({ timeout: 20_000 })
    const reviewed = await inReview()
    await bar.getByRole('button', { name: 'Hand in' }).click()
    assert.ok(await until(async () => /Handed in/.test(await bar.innerText()), 20_000), await bar.innerText())
    assert.equal(await inReview(), reviewed, 'Review and what was handed in differ')
    await backToWork(page)
    const [handedIn] = await Promise.all([context.waitForEvent('page'), on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt a').evaluate(link => link.click())])
    await handedIn.waitForLoadState()
    const sent = await handedIn.evaluate(async () => {
      const images = [...document.querySelectorAll('#ans-exr-one img')].map(image => image.getAttribute('src'))
      return { images, source: await (await fetch('hw.qmd')).text(), svg: images.length ? await (await fetch(images[0])).text() : '' }
    })
    await handedIn.close()
    assert.match(sent.source, /Typed first\./)
    assert.deepEqual(pictureIn(sent.source, 'exr-one'), sent.images, 'the page and the source handed in differ')
    assert.equal(strokesIn(sent.svg), reviewed, 'the picture handed in is not the one in Review')
    return reviewed
  }

  await draw(page)
  assert.ok(await until(async () => await atServer() === 1), await one.saved())
  // Erased, it leaves the Library; brought back just as it was, it is there again under its own name.
  const inLibrary = async () => ((await (await fetch(`${origin}/api/classroom/assignments/hw/draft/library`, { headers: { 'x-tlda-student-token': one.token } })).json()).questions['exr-one']?.photos || []).filter(item => !item.removed).map(item => item.path)
  const [name, ...more] = await inLibrary()
  assert.ok(/handwriting/.test(name) && !more.length, `${name} ${more}`)
  await page.keyboard.press('ControlOrMeta+z')
  assert.ok(await until(async () => await atServer() === 0 && !(await inLibrary()).length), 'it is still in the Library')
  await page.keyboard.press('ControlOrMeta+Shift+z')
  assert.ok(await until(async () => await atServer() === 1))
  assert.deepEqual(await inLibrary(), [name], 'it did not come back to the Library')
  held = true
  await page.keyboard.press('ControlOrMeta+z')
  assert.ok(await until(async () => await inkOn(page).count() === 0))
  assert.equal(await goesIn(), 0, 'an erased drawing was handed in')
  assert.equal(await atServer(), 1, 'the strokes were not held back')
  await draw(page)
  await draw(page)
  assert.ok(await until(async () => await inkOn(page).count() === 2))
  assert.equal(await goesIn(), 2, 'strokes that were late are not in')
  await release()
  assert.ok(await until(async () => await atServer() === 2, 30_000), 'the strokes never arrived')

  // What this canvas has not heard of yet is not erased.
  const other = await one.open(await device())
  assert.ok(await until(async () => await inkOn(other).count() === 2))
  await sleep(6000)
  held = true
  await bring(on(other).locator('#ans-exr-one'))
  await draw(other)
  assert.ok(await until(async () => await atServer() === 3))
  assert.equal(await goesIn(), 3, 'the other device’s stroke is not in')
  assert.equal(await inkOn(page).count(), 2, 'this canvas was not behind')
  assert.equal(await atServer(), 3, 'handing in took the other device’s stroke out of the homework')

  // Strokes no picture can be made of are kept, and it says that they are not in.
  await on(page).locator('body').evaluate(() => {
    const { drawing } = tldaNotebook
    Object.defineProperty(drawing, 'drawn', { get: () => () => new Map([['exr-one', { error: 'made up', shapes: ['shape:a'] }]]), set() {} })
  })
  // Leave time for the rest of that stroke, which is a change like any other.
  await sleep(2000)
  // Where something from elsewhere gets there just then, it says so, and the next press hands that in too.
  const before = await one.handIns()
  await page.route('**/homework.zip?own=*', async route => { await one.editor(source => source.replace('Typed first.', 'Typed first, and elsewhere.')); await route.continue() }, { times: 1 })
  const receipt = on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt')
  await button('.nb-hand-in')
  assert.ok(await until(async () => await receipt.innerText() === 'Not handed in. This homework changed while it was being handed in.', 20_000), await receipt.innerText())
  assert.equal(await bar.count(), 0)
  assert.equal(await one.handIns(), before, 'it was handed in all the same')
  assert.ok(await until(async () => /and elsewhere/.test(await on(page).locator('#ans-exr-one').innerText())), 'the change from elsewhere never got here')
  await button('.nb-hand-in')
  assert.ok(await until(async () => await bar.count() && /Handed in[^]*1 with handwriting left out/.test(await bar.innerText()), 20_000), await receipt.innerText())
  assert.equal(await one.handIns(), before + 1)
  await backToWork(page)
  const [handedIn] = await Promise.all([context.waitForEvent('page'), on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt a').evaluate(link => link.click())])
  await handedIn.waitForLoadState()
  assert.match(await handedIn.evaluate(async () => (await fetch('hw.qmd')).text()), /Typed first, and elsewhere\./)
})

test('a Review that took longer than handing in does not take the receipt’s place, and keeps no pictures', { timeout: 90_000 }, async () => {
  const one = student()
  const page = await one.open(await device())
  await write(page, 'What I think.')
  const over = size.viewport.width > 600 ? page : on(page)
  await over.locator('.nb-plus[aria-label="Insert"]:visible').first().click()
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), over.getByRole('button', { name: 'Choose photo or PDF' }).click()])
  await chooser.setFiles({ name: 'beds.png', mimeType: 'image/png', buffer: picture })
  assert.ok(await until(async () => /!\[[^\]]*\]\([^)]+\)/.test(await one.saved())), await one.saved())
  let asked = 0, free
  const wait = new Promise(resolve => { free = resolve })
  await page.context().route('**/draft/homework.zip?own=*', async route => { if (++asked === 1) await wait; await route.continue().catch(() => {}) })
  const bar = page.locator('.nb-review-bar'), button = name => on(page).locator(`.nb-bar:not(.nb-end-bar) ${name}`).evaluate(node => node.click())
  await button('.nb-review')
  assert.ok(await until(async () => asked === 1))
  await button('.nb-hand-in')
  assert.ok(await until(async () => /Handed in/.test(await bar.innerText().catch(() => '')), 20_000))
  const answered = page.waitForResponse(/homework\.zip\?own=/)
  free()
  await answered
  await sleep(1500)
  assert.match(await bar.innerText(), /Handed in[^]*Hand in again/, 'the older Review took the receipt’s place')
  assert.equal(await one.handIns(), 1)
  await backToWork(page)

  // A Review opened while it is being sent does not send it a second time.
  let sends = 0, answer
  const sent = new Promise(resolve => { answer = resolve })
  await page.context().route('**/mine/upload?*', async route => { sends++; const response = await route.fetch(); await sent; await route.fulfill({ response }) })
  await button('.nb-hand-in')
  assert.ok(await until(async () => sends === 1))
  await button('.nb-review')
  await bar.waitFor()
  const press = bar.locator('.nb-hand-in')
  assert.equal(await press.isDisabled(), true, 'it can be handed in twice at once')
  await press.evaluate(node => { node.disabled = false; node.click() })
  await sleep(1500)
  answer()
  assert.ok(await until(async () => /Handed in/.test(await bar.innerText())), await bar.innerText())
  await sleep(1000)
  assert.equal(sends, 1, 'it was sent twice')
  assert.equal(await press.isDisabled(), false, 'it cannot be handed in again')
  await page.context().unroute('**/mine/upload?*')
  await backToWork(page)

  // Each look gives back the pictures of the one before.
  await on(page).locator('body').evaluate(body => {
    const view = body.ownerDocument.defaultView, { createObjectURL, revokeObjectURL } = view.URL
    view.looks = new Set()
    view.URL.createObjectURL = blob => { const url = createObjectURL.call(view.URL, blob); view.looks.add(url); return url }
    view.URL.revokeObjectURL = url => { view.looks.delete(url); revokeObjectURL.call(view.URL, url) }
  })
  const kept = () => on(page).locator('body').evaluate(() => [...window.looks].length)
  await button('.nb-review')
  await bar.waitFor()
  const first = await kept()
  assert.ok(first > 0, 'no picture was made, so nothing is measured')
  await bar.getByRole('button', { name: 'Hand in' }).click()
  assert.ok(await until(async () => /Handed in/.test(await bar.innerText()), 20_000))
  assert.equal(await kept(), first, 'the earlier pictures are still held')
  await backToWork(page)
  assert.equal(await kept(), 0, 'pictures are held after Back')

  // What is in stays in, with its receipt, where it cannot be shown.
  await on(page).locator('body').evaluate(() => { document.importNode = () => { throw new Error('made up') } })
  const receipt = on(page).locator('.nb-bar:not(.nb-end-bar) .nb-receipt')
  await receipt.evaluate(node => { node.textContent = '' })
  await button('.nb-hand-in')
  assert.ok(await until(async () => (await receipt.innerText()).trim() && !/…/.test(await receipt.innerText()), 20_000))
  assert.match(await receipt.innerText(), /^Handed in .*See what you handed in/)
  assert.equal(await page.locator('.nb-review-bar').count(), 0)
})

test('a finger or a Pencil writes in an answer, a resting hand adds nothing, and a finger brushing over ink leaves it where it is',
  { timeout: 60_000, skip: canvasOnly || !size.hasTouch && 'by touch only' || (process.env.TLDA_TEST_BROWSER === 'webkit' && 'only Chromium can be sent a Pencil') }, async () => {
  const one = student()
  const page = await one.open(await device())
  const input = await page.context().newCDPSession(page)
  const finger = async (points, rest = null) => {
    const at = ([x, y], id = 0) => ({ x, y, id })
    await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at(points[0])] })
    for (const point of points.slice(1)) { await input.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [at(point)] }); await sleep(16) }
    await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  await bring(on(page).locator('#ans-exr-one'))
  const { x, y, width, height } = await on(page).locator('#ans-exr-one .nb-empty').boundingBox()
  await pickPen(page)
  const from = [x + width * 0.5, y + height * 0.4]
  await finger([from, [from[0] + 20, from[1] + 4], [from[0] + 50, from[1] + 10]])
  assert.ok(await until(async () => await inkOn(page).count() === 1), 'the finger drew nothing')
  // The Pencil, with two points of a hand down beside it.
  const pen = (type, x, y) => input.send('Input.dispatchMouseEvent', { type, x, y, pointerType: 'pen', button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
  const hand = (type, up) => input.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: from[0] + 90, y: from[1] + 90 - up, id: 0 }, { x: from[0] + 120, y: from[1] + 100 - up, id: 1 }] })
  await pen('mousePressed', from[0], from[1] + 20)
  await pen('mouseMoved', from[0] + 6, from[1] + 21)
  await hand('touchStart', 0)
  for (let i = 1; i <= 6; i++) { await pen('mouseMoved', from[0] + 6 + i * 8, from[1] + 21 + i); await hand('touchMove', i) }
  await hand('touchEnd')
  await pen('mouseReleased', from[0] + 54, from[1] + 27)
  assert.ok(await until(async () => await inkOn(page).count() === 2), `there are ${await inkOn(page).count()} strokes`)
  const drawn = async () => {
    const [path] = pictureIn(await one.saved(), 'exr-one'), files = path && await one.files()
    return files ? strFromU8(files[Object.keys(files).find(name => name.endsWith(path))] || new Uint8Array()).match(/<path d="M[^"]* L/g)?.length : 0
  }
  assert.ok(await until(async () => await drawn() === 2), `${await drawn()} of 2 strokes are in the picture`)

  await page.locator('[data-testid="tools.select"]').tap()
  await sleep(600)
  const ink = inkOn(page).first(), lies = await ink.boundingBox()
  const middle = [lies.x + lies.width / 2, lies.y + lies.height / 2]
  await finger([middle, [middle[0], middle[1] + 30], [middle[0], middle[1] + 200]])
  await sleep(800)
  const after = await ink.boundingBox()
  assert.ok(Math.abs(after.x - lies.x) < 2 && Math.abs(after.y - lies.y) < 2, `a finger took the ink along by ${after.x - lies.x}, ${after.y - lies.y}`)
  assert.equal(await drawn(), 2)
})
