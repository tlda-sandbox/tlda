// One homework open in two places, on the server students use. Run it after
// `npm run build`: node --import tsx --test tests/homework-in-two-places.browser.mjs
// TLDA_TEST_BROWSER=webkit runs it in Safari's engine.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { strToU8, zipSync } from 'fflate'
import * as playwright from 'playwright'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
// Never the synchronous kind: Git is talking to the server in this process.
const run = promisify(execFile)
const built = name => fileURLToPath(new URL(`../dist/${name}`, import.meta.url))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const qmd = '---\ntitle: Homework\n---\n\n{{< include shared/setup.qmd >}}\n\n::: {#exr-one .callout-exercise}\nExplain.\n:::\n\n::: {#ans-exr-one .callout-answer}\n\n:::\n\n'
  + '```{r}\nbeds <- read.csv("data/beds.csv")\n```\n\n::: {#exr-two .callout-exercise}\nCompute.\n:::\n\n'
  + '::: {#ans-exr-two .callout-answer}\n\n```{r}\n#| label: cell-two\ndouble(mean(beds$size))\n```\n\n:::\n\n```{r}\nbeds <- NULL\n```\n'
const handout = {
  'hw/hw.qmd': strToU8(qmd),
  'hw/shared/setup.qmd': strToU8('```{r}\n#| include: false\ndouble <- function(x) 2 * x\n```\n'),
  'hw/data/beds.csv': strToU8('size\n4\n6\n'),
}
const html = '<!doctype html><html><head><title>Homework</title></head><body><div id="exr-one" class="callout callout-exercise"><p>Explain.</p></div><div id="ans-exr-one" class="callout callout-answer"><div class="callout-header"><div class="callout-title-container">Answer</div></div><div class="callout-body"></div></div><div id="exr-two" class="callout callout-exercise"><p>Compute.</p></div><div id="ans-exr-two" class="callout callout-answer"><div class="callout-header"><div class="callout-title-container">Answer</div></div><div class="callout-body"></div></div></body></html>'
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
after(async () => {
  await browser?.close()
  await backend?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

// The homework, on tlda's canvas.
const on = page => page.frameLocator('.classroom-reader iframe')
function student() {
  const name = `student-${++students}`, token = String(students).padStart(64, '0')
  backend.store.upsertStudent({ id: `gardening:${name}`, courseId: 'gardening', displayName: name, enrollmentToken: token })
  const open = async context => {
    const page = await context.newPage()
    await page.goto(`${origin}/classroom/assignments/hw/draft?classroomToken=${token}`)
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
  return { open, saved, handIns, editor }
}
async function write(page, text, delay = 0) {
  const answer = on(page).locator('#ans-exr-one')
  await answer.locator('.nb-empty:visible, .cm-content, .nb-piece').last().click()
  await answer.locator('.cm-content').waitFor()
  await page.keyboard.press('Control+End')
  await page.keyboard.type(text, { delay })
}
// A chunk's controls are there once it is pointed at.
async function runCode(page) {
  await on(page).locator('#ans-exr-two .nb-cell').hover()
  await on(page).locator('#ans-exr-two button[aria-label="Run"]').click()
}
const shown = async page => (await on(page).locator('#ans-exr-one .callout-body').innerText()).trim().replace(/\s*\n\s*/g, '\n')
const until = async (check, ms = 12_000) => {
  const deadline = Date.now() + ms
  while (!await check()) { if (Date.now() > deadline) return false; await sleep(100) }
  return true
}
const times = (text, part) => text.split(part).length - 1

test('two devices slowly typing in one answer keep every word of both, once', { timeout: 60_000 }, async () => {
  const { open, saved } = student()
  const laptop = await open(await browser.newContext()), tablet = await open(await browser.newContext())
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
  const page = await open(await browser.newContext())
  await write(page, 'from the page')
  assert.ok(await until(async () => (await saved()).includes('from the page')))
  await editor(text => text.replace('from the page', 'from the page\n\nfrom the editor'))
  assert.ok(await until(async () => (await shown(page)).includes('from the editor')), await shown(page))
  await page.keyboard.type(' and on')
  assert.ok(await until(async () => /from the page and on\n\nfrom the editor/.test(await saved())), await saved())
})

test('what was typed offline in a tab that was then closed is there when the homework is opened again', { timeout: 60_000 }, async () => {
  const { open, saved } = student()
  const context = await browser.newContext()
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

test('what somebody else left behind in a shared browser is not added to this homework', { timeout: 60_000 }, async () => {
  const one = student(), two = student()
  const context = await browser.newContext()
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

test('code in an answer finds what the homework defined above it, and its data', { timeout: 60_000 }, async () => {
  const page = await student().open(await browser.newContext())
  const answer = on(page).locator('#ans-exr-two')
  await runCode(page)
  const output = answer.locator('.nb-output')
  assert.ok(await until(async () => /\S/.test(await output.innerText()), 45_000), 'the code printed nothing')
  assert.equal((await output.innerText()).trim(), '[1] 10')
})

test('handing in from the website sends the answers as they read, and what was handed in stays as it was', { timeout: 60_000 }, async () => {
  const one = student()
  const page = await one.open(await browser.newContext())
  await write(page, 'The spread is $\\hat\\sigma$ <b>bold</b>.')
  await runCode(page)
  assert.ok(await until(async () => /10/.test(await on(page).locator('#ans-exr-two .nb-output').innerText()), 45_000))
  await on(page).getByRole('button', { name: 'Hand in' }).click()
  const receipt = on(page).locator('.nb-receipt')
  assert.ok(await until(async () => /^Handed in .*See what you handed in$/.test(await receipt.innerText())), await receipt.innerText())
  await write(page, ' Typed afterwards.')
  assert.ok(await until(async () => (await one.saved()).includes('Typed afterwards')))

  const [handedIn] = await Promise.all([page.context().waitForEvent('page'), receipt.locator('a').click()])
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

test('handing in says first what is missing, and a lost answer is not a second hand-in', { timeout: 60_000 }, async () => {
  const one = student()
  const page = await one.open(await browser.newContext())
  const button = on(page).getByRole('button', { name: 'Hand in', exact: true })
  await button.click()
  const dialog = page.locator('dialog')
  await dialog.waitFor()
  assert.match(await dialog.innerText(), /1 of the 2 questions has no answer yet[^]*has not been run/)
  await dialog.getByRole('button', { name: 'Go back' }).click()
  assert.equal(await one.handIns(), 0)

  let uploads = 0
  await page.route('**/mine/upload**', async route => {
    if (uploads++) return route.continue()
    await route.fetch()
    return route.abort()
  })
  await button.click()
  await dialog.getByRole('button', { name: 'Hand in anyway' }).click()
  assert.ok(await until(async () => /^Handed in/.test(await on(page).locator('.nb-receipt').innerText())), await on(page).locator('.nb-receipt').innerText())
  assert.deepEqual([uploads, await one.handIns()], [2, 1])
})

test('a result shows on the student’s other device, open already or opened later, and changed code says to run it again', { timeout: 60_000 }, async () => {
  const one = student()
  const output = page => on(page).locator('#ans-exr-two .nb-output')
  const says = async (page, text, ms) => assert.ok(await until(async () => (await output(page).innerText()).trim() === text, ms), await output(page).innerText())
  const laptop = await one.open(await browser.newContext())
  const tablet = await one.open(await browser.newContext())
  await says(laptop, 'Run this to see the result here.')
  await says(tablet, 'Run this to see the result here.')
  await runCode(laptop)
  await says(laptop, '[1] 10', 45_000)
  await says(tablet, '[1] 10')
  const phone = await one.open(await browser.newContext())
  await says(phone, '[1] 10')
  await one.editor(text => text.replace('double(mean(beds$size))', 'max(beds$size)'))
  for (const page of [laptop, tablet, phone]) await says(page, 'This code has changed since it was run. Run it again to see the result.')
  await runCode(tablet)
  await says(tablet, '[1] 6', 45_000)
  await says(laptop, '[1] 6')
})
