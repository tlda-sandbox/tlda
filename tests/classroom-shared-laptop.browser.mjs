// Two students taking turns at one laptop, in the same tab. What the first one
// left there, text that never reached the class server and the results of code,
// is never shown to the second, saved as theirs or handed in by them, and is
// there when the first one signs back in.
//
// Usage, after vite build: node --import tsx tests/classroom-shared-laptop.browser.mjs [--shots <folder>]
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as playwright from 'playwright'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { classroomSite } from './helpers/classroom-site.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const at = process.argv.indexOf('--shots'), shots = at < 0 ? null : process.argv[at + 1], dist = path.resolve('dist')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-laptop-')), book = path.join(dir, 'pub/static/book/homework')
fs.mkdirSync(path.join(book, 'handouts'), { recursive: true })
for (const name of ['files', 'rooms']) fs.mkdirSync(path.join(dir, name))
fs.writeFileSync(path.join(dir, 'pub/manifest.json'), '{}')
const box = (id, title) => `<div id="${id}" class="callout"><div class="callout-header"><div class="callout-title-container">${title}</div></div><div class="callout-body"></div></div>`
fs.writeFileSync(path.join(book, 'hw.html'), `<!doctype html><html><head><title>Beds</title></head><body>${['one', 'two'].map(n => `${box(`exr-${n}`, 'Exercise').replace('"callout"', '"callout callout-exercise"')}${box(`ans-exr-${n}`, 'Answer').replace('"callout"', '"callout callout-answer"')}`).join('')}</body></html>`)
fs.writeFileSync(path.join(book, 'handouts/hw-handout.zip'), zipSync({ 'hw/hw.qmd': strToU8('---\ntitle: Beds\n---\n\n::: {#exr-one .callout-exercise}\nExplain.\n:::\n\n::: {#ans-exr-one .callout-answer}\n\n:::\n\n::: {#exr-two .callout-exercise}\nCompute.\n:::\n\n::: {#ans-exr-two .callout-answer}\n\n```{r}\n#| label: cell-two\nsum(40, 2)\n```\n\n:::\n') }))

const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: path.join(dir, 'files'), roomsRoot: path.join(dir, 'rooms'), clientLogFile: path.join(dir, 'log'), publicationManifestPath: path.join(dir, 'pub/manifest.json') })
await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
const site = await classroomSite({ dist, port: () => backend.server.address().port }), { origin } = site, { store } = backend
store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
store.upsertAssignment({ id: 'hw', courseId: 'garden', title: 'Beds', dueAt: '2999-01-21T23:59:00-05:00', bookPageFile: 'homework/hw.html' })

const browser = await playwright[process.env.TLDA_TEST_BROWSER || 'chromium'].launch()
const until = async (check, what, ms = 20_000) => { for (const end = Date.now() + ms; !await check();) { assert.ok(Date.now() < end, what); await new Promise(resolve => setTimeout(resolve, 150)) } }
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage()
  page.setDefaultTimeout(20_000)
  const shot = name => shots && page.screenshot({ path: path.join(shots, `${name}.png`) })
  const homework = page.frameLocator('.classroom-reader iframe'), answer = homework.locator('#ans-exr-one'), output = homework.locator('#ans-exr-two .nb-output')
  const open = async () => {
    await page.goto(`${origin}/classroom/assignments/hw/draft`)
    await homework.locator('html[data-tlda-notebook="ready"]').waitFor()
    await page.waitForTimeout(1500)
  }
  const join = async name => {
    await page.goto(`${origin}/app.html?workspace=classroom-register&course=garden`)
    await page.getByLabel('Name you go by').fill(name)
    await page.getByLabel('University email').fill(`${name.toLowerCase()}@school.example`)
    await page.getByRole('button', { name: 'Join', exact: true }).click()
    await page.getByRole('button', { name: 'Not now' }).or(page.getByText(`Signed in as ${name}.`)).first().waitFor()
    if (await page.getByRole('button', { name: 'Not now' }).count()) await page.getByRole('button', { name: 'Not now' }).click()
    await page.getByText(`Signed in as ${name}.`).waitFor()
  }
  const signOut = async name => {
    await page.goto(`${origin}/app.html?course=garden`)
    await page.getByRole('button', { name: new RegExp(name) }).first().click()
    await page.getByRole('button', { name: /^Sign out/ }).first().click()
    await until(async () => !(await page.locator('body').innerText()).includes(name), `${name} is signed out`)
  }
  const write = async text => {
    await answer.locator('.nb-empty:visible, .cm-content, .nb-piece').last().click()
    await answer.locator('.cm-content').waitFor()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(text, { delay: 10 })
  }
  const everything = async () => (await Promise.all(page.frames().map(frame => frame.content().catch(() => '')))).join(' ')

  // The first student: one sentence saved, code run, and one sentence that never got out.
  await join('Ada')
  const adasToken = await page.evaluate(() => JSON.parse(localStorage.getItem('tlda-classroom-token:garden')).activeToken)
  await open()
  await write('Adas saved words.')
  await homework.locator('#ans-exr-two .nb-cell').hover()
  await homework.locator('#ans-exr-two button[aria-label="Run"]').click()
  await until(async () => /42/.test(await output.innerText()), 'the code ran', 60_000)
  const source = async token => (await (await fetch(`${origin}/api/classroom/assignments/hw/draft/source`, { headers: { 'x-tlda-student-token': token } })).json()).document
  await until(async () => (await source(adasToken)).includes('Adas saved words.'), 'the first sentence is saved')
  await page.route('**/draft/source**', route => route.request().method() === 'GET' ? route.continue() : route.abort())
  await write(' Adas unsent words.')
  await page.waitForTimeout(1500)
  await shot('1-ada')
  assert.ok(!(await source(adasToken)).includes('unsent'))
  await signOut('Ada')
  await page.unroute('**/draft/source**')

  // The second, in the same tab.
  await join('Bo')
  const bosToken = await page.evaluate(() => JSON.parse(localStorage.getItem('tlda-classroom-token:garden')).activeToken)
  await open()
  await shot('2-bo')
  assert.ok(!/Adas/.test(await everything()), 'nothing the first student wrote is shown')
  assert.doesNotMatch(await output.innerText(), /42/, 'nor what their code gave')
  await write('Bos own words.')
  await until(async () => (await source(bosToken)).includes('Bos own words.'), 'the second student’s work is saved')
  assert.doesNotMatch(await source(bosToken), /Adas/)
  await homework.getByRole('button', { name: 'Hand in', exact: true }).first().click()
  await page.getByRole('button', { name: 'Hand in anyway' }).click()
  await until(async () => /Handed in/.test(await homework.locator('.nb-receipt').first().innerText()), 'it is handed in')
  const mine = store.getSubmission('hw', 'garden:bo@school.example')
  const files = unzipSync(fs.readFileSync(path.join(dir, 'files', mine.contentRef, 'received', mine.archiveFile)))
  const sent = Object.entries(files).filter(([name]) => /\.(qmd|html)$/.test(name)).map(([, bytes]) => strFromU8(bytes)).join('\n')
  assert.match(sent, /Bos own words\./)
  assert.doesNotMatch(sent, /Adas|\[1\] 42/, 'the hand-in has nothing of the first student’s')
  await signOut('Bo')

  // The first student again: everything is there, and the unsent sentence goes now.
  await page.goto(`${origin}/app.html?course=garden&classroomToken=${adasToken}`)
  await page.locator('.classroom-gradebook').waitFor()
  await open()
  await shot('3-ada-again')
  assert.match(await answer.innerText(), /Adas saved words\. Adas unsent words\./, 'the unsent words are back')
  assert.ok(!/Bos own/.test(await everything()))
  await until(async () => (await source(adasToken)).includes('Adas unsent words.'), 'and are saved now')
  console.log('ok: two students taking turns at one laptop each have their own work, and only their own')
} finally {
  await browser.close(); site.close(); await backend.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(0)
