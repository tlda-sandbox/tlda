// A made-up class, from joining to getting homework back, on one class server
// and through the pages students and graders use. Two students at once each join
// with a picture and a passkey, work on two devices, have the class server go
// down in the middle of an answer, and hand in. The grader marks both and gives
// them back, and each student reads their own.
//
// Usage, after vite build:
//   node --import tsx tests/classroom-whole-term.browser.mjs [--shots <folder>]
// With a copy of a class site, it does a real homework from it:
//   --publication <folder with manifest.json and static/> --page homework/<name>.html --answer <id of the box to write in>
// TLDA_TEST_BROWSER=webkit runs it in Safari's engine, without passkeys, which can
// only be made up in Chromium. TLDA_TEST_DEVICE='iPhone 13' or 'iPad (gen 7)' is what
// the students hold; the grader's is a tablet too, or a laptop beside a phone.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as playwright from 'playwright'
import { strToU8, zipSync } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { classroomSite } from './helpers/classroom-site.mjs'
import { press as pressInHomework } from './helpers/press-in-homework.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const flag = name => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? null : process.argv[at + 1] }
const dist = path.resolve('dist'), shots = flag('shots')
if (!fs.existsSync(path.join(dist, 'classroom.html'))) throw new Error(`There is no built Classroom page at ${dist}/classroom.html. Run vite build.`)

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-term-'))
const publication = path.resolve(flag('publication') || path.join(dir, 'pub')), bookPage = flag('page') || 'homework/hw.html', box = flag('answer') || 'ans-exr-one'
for (const name of ['files', 'rooms']) fs.mkdirSync(path.join(dir, name))
const callout = (kind, id, text) => `<div id="${kind}-${id}" class="callout callout-${kind === 'ans' ? 'answer' : 'exercise'}"><div class="callout-header"><div class="callout-title-container">${kind}</div></div><div class="callout-body">${text}</div></div>`
if (!flag('publication')) {
  const book = path.join(publication, 'static/book/homework')
  fs.mkdirSync(path.join(book, 'handouts'), { recursive: true })
  fs.writeFileSync(path.join(publication, 'manifest.json'), '{}')
  fs.writeFileSync(path.join(book, 'hw.html'), `<!doctype html><html><head><title>Beds</title></head><body>${callout('exr', 'exr-one', '<p>Count the beds.</p>')}${callout('ans', 'exr-one', '')}<script type="application/x-quarto-qmd" data-hw-notebook-source>
---
title: Beds
tlda-classroom-assignment: "hw"
---
</script></body></html>`)
  fs.writeFileSync(path.join(book, 'handouts/hw-handout.zip'), zipSync({ 'hw/hw.qmd': strToU8('---\ntitle: Beds\n---\n\n::: {#exr-one .callout-exercise}\nCount the beds.\n:::\n\n::: {#ans-exr-one .callout-answer}\n\n:::\n') }))
}
// The class is given a homework's name and due date. Its page is found by the name in it.
const named = /^tlda-classroom-assignment: *"?([^"\s]+)/m.exec(fs.readFileSync(path.join(publication, 'static/book', bookPage), 'utf8'))[1]
let backend, port
const site = await classroomSite({ port: () => port })
const start = async () => {
  backend = createClassroomBackend({ database: path.join(dir, 'classroom.db'), filesRoot: path.join(dir, 'files'), roomsRoot: path.join(dir, 'rooms'),
    clientLogFile: path.join(dir, 'client.log'), publicationManifestPath: path.join(publication, 'manifest.json'), readerUrls: [`${site.origin}/`] })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  port = backend.server.address().port
}
await start()
const { origin } = site
// As long as a real one: a short word turns up by chance in an embedded font.
const FERN = randomBytes(32).toString('hex')
{
  const { store } = backend
  store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
  store.registerInstructor({ courseId: 'garden', displayName: 'Fern', universityLogin: 'fern', token: FERN })
  store.upsertAssignment({ id: named, courseId: 'garden', title: 'Beds', dueAt: '2999-01-21T23:59:00-05:00' })
}

const kind = process.env.TLDA_TEST_BROWSER || 'chromium', passkeys = kind === 'chromium'
const { defaultBrowserType, ...held } = playwright.devices[process.env.TLDA_TEST_DEVICE] || { viewport: { width: 1280, height: 860 } }
const press = locator => pressInHomework(locator, held.hasTouch)
const browser = await playwright[kind].launch()
const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, what, ms = 25_000) => { for (const end = Date.now() + ms; !await check();) { assert.ok(Date.now() < end, what); await sleep(150) } }
try {
  const device = async (size = held) => {
    const context = await browser.newContext(size), page = await context.newPage()
    page.setDefaultTimeout(25_000)
    if (!passkeys) return { page }
    const keys = await context.newCDPSession(page)
    await keys.send('WebAuthn.enable')
    const { authenticatorId } = await keys.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })
    return { page, keys, authenticatorId }
  }
  // Where a posted homework's own link leads.
  const homeworkPage = `${origin}/classroom/assignments/${named}/draft`
  const opened = page => homework(page).locator('html[data-tlda-notebook="ready"]').waitFor()
  const homework = page => page.frameLocator('.classroom-reader iframe')
  const answer = page => homework(page).locator(`#${box}`)
  const write = async (page, text) => {
    await press(answer(page).locator('.nb-empty:visible, .cm-content, .nb-piece').last())
    await answer(page).locator('.cm-content').waitFor()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(text, { delay: 15 })
  }
  const shows = (page, text) => until(async () => (await answer(page).innerText()).includes(text), `it shows “${text}”`)

  const join = async (name, pronouns, colour) => {
    const student = { name, email: `${name.toLowerCase()}@school.example`, first: await device(), second: await device() }
    const { page } = student.first
    await page.goto(homeworkPage)
    await page.getByLabel('Name you go by').fill(name)
    await page.getByLabel('University email').fill(student.email)
    await page.getByLabel(/^Pronouns/).fill(pronouns)
    const portrait = await page.evaluate(fill => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 500; const pen = canvas.getContext('2d'); pen.fillStyle = fill; pen.fillRect(0, 0, 500, 500); return canvas.toDataURL('image/png').split(',')[1] }, colour)
    await page.locator('input[type=file]').first().setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(portrait, 'base64') })
    await page.getByRole('button', { name: 'Change', exact: true }).waitFor()
    await shot(page, `${name}-1-join`)
    await page.getByRole('button', { name: 'Join', exact: true }).click()
    // A browser without passkeys isn't asked about one.
    const passkey = page.getByRole('button', { name: passkeys ? 'Make a passkey' : 'Not now' })
    await passkey.or(page.locator('.classroom-reader')).first().waitFor()
    if (await passkey.count()) await passkey.click()
    await opened(page)
    const row = () => backend.store.db.prepare('SELECT pronouns, picture FROM students WHERE id=?').get(`garden:${student.email}`)
    assert.ok(row().picture, `${name}’s picture was saved before the homework opened`)
    assert.equal(row().pronouns, pronouns)

    // The same passkey works on the second device, as a phone's or Apple's does.
    const { page: other } = student.second
    if (passkeys) {
      const { credentials } = await student.first.keys.send('WebAuthn.getCredentials', { authenticatorId: student.first.authenticatorId })
      await student.second.keys.send('WebAuthn.addCredential', { authenticatorId: student.second.authenticatorId, credential: credentials[0] })
      await other.goto(homeworkPage)
      await other.getByRole('button', { name: 'Join with my passkey' }).click()
      await opened(other)
    } else {
      const token = await page.evaluate(() => JSON.parse(localStorage.getItem('tlda-classroom-token:garden')).accounts[0].token)
      await other.goto(`${origin}/app.html?course=garden&classroomToken=${token}`)
      await other.locator('.classroom-gradebook').waitFor()
    }
    await other.goto(homeworkPage)
    await opened(other)
    return student
  }
  const students = await Promise.all([join('Ada', 'she/her', 'teal'), join('Bo', 'they/them', 'coral')])
  assert.equal(backend.store.listStudents('garden').length, 2, 'two students, each on two devices')
  console.log(`ok: two students joined at once, with pronouns, a picture${passkeys ? ' and a passkey' : ''}, each on two devices`)

  await Promise.all(students.map(async ({ name, first, second }) => {
    await write(first.page, `${name} wrote this.`)
    await shows(second.page, `${name} wrote this.`)
    await write(second.page, ` ${name} added this.`)
    await shows(first.page, `${name} added this.`)
  }))
  console.log('ok: each works on both devices, and both show it')

  // A real homework's R, with its packages and data: a plot from code that a student types.
  if (flag('publication')) {
    await Promise.all(students.map(async ({ name, first: { page } }) => {
      const cell = homework(page).locator('.nb-cell').last()
      await press(cell.locator('.nb-code').last())
      await cell.locator('.cm-content').waitFor()
      await page.keyboard.press('Control+End')
      await page.keyboard.insertText('\nlibrary(tidyverse)\ntibble(W, Y) |> summarize(n = n())\nggplot(tibble(W, Y), aes(W, Y)) + geom_point()')
      await press(cell.locator('button[aria-label="Run"]').first())
      await until(async () => await cell.locator('img').count() || /Error|could not/.test(await cell.innerText()), 'R answers', 120_000)
      await shot(page, `${name}-1-plot`)
      assert.equal(await cell.locator('img').count(), 1, `${name} has no plot: ${await cell.innerText()}`)
    }))
    console.log('ok: each drew a plot with the homework’s own packages and data')
  }

  // The class server goes down in the middle of an answer. What is typed stays on
  // the page, Hand in does not claim anything, and it is all saved afterwards.
  await backend.close()
  await Promise.all(students.map(async ({ name, first: { page } }) => {
    await write(page, ` ${name} typed this while it was down.`)
    await sleep(3000)
    await shot(page, `${name}-2-down`)
    console.log(`   ${name} sees:`, (await homework(page).locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 260))
    await press(homework(page).getByRole('button', { name: 'Hand in', exact: true }).first())
    await until(async () => /^Not handed in\. The class server isn’t answering\. Your work is saved/.test(await homework(page).locator('.nb-receipt').first().innerText()), 'it says that it is not handed in, and that nothing is lost', 40_000)
    await shot(page, `${name}-3-hand-in-down`)
    assert.match(await answer(page).innerText(), new RegExp(`${name} typed this while it was down\\.`))
  }))
  await start()
  await Promise.all(students.map(({ name, second }) => shows(second.page, `${name} typed this while it was down.`)))
  console.log('ok: the class server went down in the middle of an answer, and nothing typed was lost')

  // Pressed again now that it is back, as the page says to.
  await Promise.all(students.map(async ({ name, first: { page } }) => {
    await press(homework(page).getByRole('button', { name: 'Hand in', exact: true }).first())
    await until(async () => /^Handed in/.test(await homework(page).locator('.nb-receipt').first().innerText()), `there is a receipt for ${name}`, 60_000)
    await shot(page, `${name}-4-handed-in`)
  }))
  const receipt = ({ email }) => backend.store.getSubmission(named, `garden:${email}`)
  const receipts = students.map(student => receipt(student).submittedAt)
  assert.deepEqual(students.map(student => receipt(student).handIns.length), [1, 1])
  console.log('ok: both handed in, each once, with a receipt')

  // The grader marks both and gives them back.
  const grader = await device(held.viewport.width > 600 ? held : { viewport: { width: 1280, height: 860 } })
  const panel = grader.page.locator('.tlda-marking-panel')
  for (const { name } of students) {
    await grader.page.goto(`${origin}/app.html?course=garden&classroomToken=${FERN}&problem=${box}`)
    await grader.page.locator('.classroom-gradebook tr', { hasText: name }).getByRole('button', { name: 'ungraded' }).click()
    await panel.getByText('Writing · not recorded').waitFor()
    const marked = () => grader.page.locator('iframe[srcdoc]:visible').evaluateAll(frames => frames.map(frame => new DOMParser().parseFromString(frame.srcdoc, 'text/html').body.textContent).join(' '))
    await until(async () => { const text = await marked(); return ['wrote this.', 'added this.', 'typed this while it was down.'].every(words => text.includes(`${name} ${words}`)) }, 'the grader reads the whole answer')
    await grader.page.locator('[data-testid="tools.draw"], [title*="Draw"], [aria-label*="Draw"]').first().click()
    const y = held.viewport.height / 2 + 120
    await grader.page.mouse.move(320, y); await grader.page.mouse.down()
    for (let i = 0; i < 20; i++) await grader.page.mouse.move(320 + i * 8, y + (i % 2) * 12)
    await grader.page.mouse.up()
    await shot(grader.page, `${name}-5-marked`)
    await panel.getByRole('button', { name: 'Return', exact: true }).click()
    await panel.getByText(`returned to ${name}`).waitFor()
  }
  console.log('ok: both marked, and given back')

  await Promise.all(students.map(async ({ name, first: { page } }, i) => {
    await page.goto(`${origin}/app.html?course=garden`)
    await page.locator('.classroom-gradebook td button', { hasText: 'returned' }).click()
    const inbox = page.locator('.classroom-sticky-inbox')
    await inbox.getByRole('button').first().click()
    await inbox.getByText('Fern').click()
    await until(async () => await page.locator('.tl-shape[data-shape-type="draw"]:visible').count() === 1, 'what the grader drew is there')
    await shot(page, `${name}-6-returned`)
    if (held.viewport.width <= 600) assert.equal(await page.locator('[data-testid="tools.draw"]:visible').count(), 0, 'the drawing tools wait to be asked for')
    const everything = (await Promise.all(page.frames().map(frame => frame.content().catch(() => '')))).join(' ')
    assert.ok(everything.includes(`${name} wrote this.`) && !everything.includes(`${students[1 - i].name} wrote this.`), 'each sees their own, and only their own')
  }))
  assert.deepEqual(students.map(student => receipt(student).submittedAt), receipts, 'the receipts have not changed')
  console.log('ok: each reads what came back to them')
} catch (error) {
  // What everybody was looking at when it went wrong.
  let n = 0
  for (const page of browser.contexts().flatMap(context => context.pages())) {
    console.log(`page ${++n}: ${page.url()}\n   ${(await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 400)}`)
    for (const alert of await page.getByRole('alert').allInnerTexts().catch(() => [])) console.log('   SAYS:', alert.replace(/\s+/g, ' '))
    await shot(page, `failed-${n}`).catch(() => {})
  }
  if (shots) fs.cpSync(dir, path.join(shots, 'failed'), { recursive: true })
  throw error
} finally {
  await browser.close()
  site.close()
  await backend.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(0)
