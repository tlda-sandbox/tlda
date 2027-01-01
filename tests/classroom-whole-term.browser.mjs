// A made-up class, from joining to getting homework back, on one class server
// and through the pages students and graders use: a student joins with a
// picture and a passkey, works on a laptop and a tablet, signs back in on the
// tablet with the passkey, and hands in; the grader marks it and gives it back;
// the student reads it on the other device.
//
// Usage, after vite build:
//   node --import tsx tests/classroom-whole-term.browser.mjs [--dist <folder>] [--shots <folder>]
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { strToU8, zipSync } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { classroomSite } from './helpers/classroom-site.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const flag = name => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? null : process.argv[at + 1] }
const dist = path.resolve(flag('dist') || 'dist'), shots = flag('shots')
if (!fs.existsSync(path.join(dist, 'classroom.html'))) throw new Error(`There is no built Classroom page at ${dist}/classroom.html. Run vite build, or pass --dist <folder>.`)

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-term-'))
const book = path.join(dir, 'pub/static/book/homework')
fs.mkdirSync(path.join(book, 'handouts'), { recursive: true })
for (const name of ['files', 'rooms']) fs.mkdirSync(path.join(dir, name))
const box = (kind, id, text) => `<div id="${kind}-${id}" class="callout callout-${kind === 'ans' ? 'answer' : 'exercise'}"><div class="callout-header"><div class="callout-title-container">${kind}</div></div><div class="callout-body">${text}</div></div>`
fs.writeFileSync(path.join(dir, 'pub/manifest.json'), '{}')
fs.writeFileSync(path.join(book, 'hw.html'), `<!doctype html><html><head><title>Beds</title></head><body>${box('exr', 'exr-one', '<p>Count the beds.</p>')}${box('ans', 'exr-one', '')}</body></html>`)
fs.writeFileSync(path.join(book, 'handouts/hw-handout.zip'), zipSync({ 'hw/hw.qmd': strToU8('---\ntitle: Beds\n---\n\n::: {#exr-one .callout-exercise}\nCount the beds.\n:::\n\n::: {#ans-exr-one .callout-answer}\n\n:::\n') }))

const backend = createClassroomBackend({ database: path.join(dir, 'classroom.db'), filesRoot: path.join(dir, 'files'), roomsRoot: path.join(dir, 'rooms'),
  clientLogFile: path.join(dir, 'client.log'), publicationManifestPath: path.join(dir, 'pub/manifest.json') })
await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
const site = await classroomSite({ dist, port: () => backend.server.address().port })
const { origin } = site, { store } = backend
store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
store.registerInstructor({ courseId: 'garden', displayName: 'Fern', universityLogin: 'fern', token: 'fern' })
store.upsertAssignment({ id: 'hw', courseId: 'garden', title: 'Beds', dueAt: '2999-01-21T23:59:00-05:00', bookPageFile: 'homework/hw.html' })

const browser = await chromium.launch()
const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }) }
const until = async (check, what, ms = 20_000) => { for (const end = Date.now() + ms; !await check();) { assert.ok(Date.now() < end, what); await new Promise(resolve => setTimeout(resolve, 150)) } }
try {
  const device = async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } }), page = await context.newPage()
    page.setDefaultTimeout(20_000)
    const keys = await context.newCDPSession(page)
    await keys.send('WebAuthn.enable')
    const { authenticatorId } = await keys.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })
    return { page, keys, authenticatorId }
  }
  const join = `${origin}/app.html?workspace=classroom-register&course=garden`

  // Join, with pronouns, a picture and a passkey.
  const laptop = await device()
  await laptop.page.goto(join)
  await laptop.page.getByLabel('Name you go by').fill('Ada')
  await laptop.page.getByLabel('University email').fill('ada@school.example')
  await laptop.page.getByLabel(/^Pronouns/).fill('she/her')
  const portrait = await laptop.page.evaluate(() => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 500; const pen = canvas.getContext('2d'); pen.fillStyle = 'teal'; pen.fillRect(0, 0, 500, 500); return canvas.toDataURL('image/png').split(',')[1] })
  await laptop.page.locator('input[type=file]').first().setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(portrait, 'base64') })
  await shot(laptop.page, '1-join')
  await laptop.page.getByRole('button', { name: 'Join', exact: true }).click()
  await laptop.page.getByRole('button', { name: 'Make a passkey' }).click()
  await laptop.page.getByText('Signed in as Ada.').waitFor()
  const row = () => store.db.prepare("SELECT pronouns, picture FROM students WHERE id='garden:ada@school.example'").get()
  await until(() => row().picture, 'the picture was saved')
  assert.equal(row().pronouns, 'she/her')
  console.log('ok: joined, with pronouns, a picture and a passkey')

  // The same passkey signs her in on the tablet, as a phone's or Apple's does.
  const tablet = await device()
  const { credentials } = await laptop.keys.send('WebAuthn.getCredentials', { authenticatorId: laptop.authenticatorId })
  await tablet.keys.send('WebAuthn.addCredential', { authenticatorId: tablet.authenticatorId, credential: credentials[0] })
  await tablet.page.goto(join)
  await tablet.page.getByRole('button', { name: 'Join with my passkey' }).click()
  await tablet.page.getByText('Signed in as Ada.').waitFor()
  assert.equal(store.listStudents('garden').length, 1, 'she is one student, on two devices')

  // Work on both: each shows what the other wrote.
  const homework = page => page.frameLocator('.classroom-reader iframe')
  for (const { page } of [laptop, tablet]) {
    await page.goto(`${origin}/classroom/assignments/hw/draft`)
    await homework(page).locator('html[data-tlda-notebook="ready"]').waitFor()
  }
  const answer = page => homework(page).locator('#ans-exr-one')
  const write = async (page, text) => {
    await answer(page).locator('.nb-empty:visible, .cm-content, .nb-piece').last().click()
    await answer(page).locator('.cm-content').waitFor()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(text, { delay: 15 })
  }
  await write(laptop.page, 'Six beds on the laptop.')
  await until(async () => /Six beds on the laptop\./.test(await answer(tablet.page).innerText()), 'the tablet shows it')
  await write(tablet.page, ' And two on the tablet.')
  await until(async () => /And two on the tablet\./.test(await answer(laptop.page).innerText()), 'the laptop shows it')
  console.log('ok: one student, working on two devices')

  // Hand in, from the tablet.
  await homework(tablet.page).getByRole('button', { name: 'Hand in', exact: true }).click()
  await until(async () => /^Handed in/.test(await homework(tablet.page).locator('.nb-receipt').innerText()), 'there is a receipt')
  await shot(tablet.page, '2-handed-in')
  const receipt = store.getSubmission('hw', 'garden:ada@school.example')
  assert.equal(receipt.handIns.length, 1)
  console.log('ok: handed in, with a receipt')

  // The grader marks it and gives it back.
  const grader = await device()
  await grader.page.goto(`${origin}/app.html?course=garden&classroomToken=fern`)
  await grader.page.locator('.classroom-gradebook tr', { hasText: 'Ada' }).getByRole('button', { name: 'ungraded' }).click()
  const panel = grader.page.locator('.tlda-marking-panel')
  await panel.getByText('Writing · not recorded').waitFor()
  const marked = () => grader.page.locator('iframe[srcdoc]:visible').evaluateAll(frames => frames.map(frame => new DOMParser().parseFromString(frame.srcdoc, 'text/html').body.textContent).join(' '))
  await until(async () => /Six beds on the laptop\..*And two on the tablet\./s.test(await marked()), 'the grader reads the answer')
  await grader.page.locator('[data-testid="tools.draw"], [title*="Draw"], [aria-label*="Draw"]').first().click()
  await grader.page.mouse.move(420, 560); await grader.page.mouse.down()
  for (let i = 0; i < 20; i++) await grader.page.mouse.move(420 + i * 10, 560 + (i % 2) * 12)
  await grader.page.mouse.up()
  await shot(grader.page, '3-marked')
  await panel.getByRole('button', { name: 'Return', exact: true }).click()
  await panel.getByText('returned to Ada').waitFor()
  console.log('ok: marked, and given back')

  // And the student reads it, on the laptop.
  await laptop.page.goto(`${origin}/app.html?course=garden`)
  await laptop.page.locator('.classroom-gradebook td button', { hasText: 'returned' }).click()
  const inbox = laptop.page.locator('.classroom-sticky-inbox')
  await inbox.getByRole('button').first().click()
  await inbox.getByText('Fern').click()
  const ink = laptop.page.locator('.tl-shape[data-shape-type="draw"]:visible')
  await until(async () => await ink.count() === 1, 'what the grader drew is there')
  await shot(laptop.page, '4-returned')
  assert.equal(store.getSubmission('hw', 'garden:ada@school.example').submittedAt, receipt.submittedAt, 'the receipt has not changed')
  console.log('ok: the student reads what came back')
} finally {
  await browser.close()
  site.close()
  await backend.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(0)
