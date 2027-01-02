// A note file the way somebody without tlda has it: opened from their disk, in a
// preview that runs no scripts, and as the notebook that its last line loads.
// TLDA_TEST_BROWSER=webkit does it in Safari's engine; KEEP=<folder> leaves the files and pictures of them.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as playwright from 'playwright'
import { buildNoteNotebook, loadFrom } from '../packages/note-file/build-notebook.mjs'
import { readNoteFile, toBase64, writeNoteFile } from '../packages/note-file/file.mjs'
import { withMath } from '../packages/note-file/fonts.mjs'
import { outgoing } from '../packages/note-file/outgoing.mjs'
import { buildNoteFileParts } from '../packages/note-file/parts.mjs'
import { note, own, photo, plot } from '../packages/note-file/test/example.mjs'

const keep = process.env.KEEP
const dir = keep || mkdtempSync(join(tmpdir(), 'note-file-')), engine = process.env.TLDA_TEST_BROWSER || 'chromium'
const path = join(dir, 'beds.md.html')
const address = (bytes, type) => `data:${type};base64,${toBase64(new Uint8Array(Buffer.from(bytes)))}`
const pictures = new Map([['beds-by-light.svg', address(plot, 'image/svg+xml')], ['corner.png', address(photo, 'image/png')]])
const { defaultBrowserType, ...phone } = playwright.devices['iPhone 13 Mini']
let browser, file, server, made, serve = name => made.files.get(name)
before(async () => {
  mkdirSync(dir, { recursive: true })
  const parts = await buildNoteFileParts()
  made = await buildNoteNotebook({ parts })
  server = http.createServer((asked, answer) => {
    const body = serve(asked.url.split('/').pop())
    answer.writeHead(body ? 200 : 404, { 'Access-Control-Allow-Origin': '*', 'Content-Type': { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }[extname(asked.url)] || 'text/plain' }).end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { markdown } = outgoing(note, { id: 'k3f9-2mq8', own })
  file = writeNoteFile({ markdown, parts: withMath(parts), pictures, load: loadFrom(`http://127.0.0.1:${server.address().port}`, made) })
  writeFileSync(path, file)
  browser = await playwright[engine].launch()
})
after(async () => { await browser?.close(); server?.closeAllConnections(); server?.close(); if (!keep) rmSync(dir, { recursive: true, force: true }) })

/** The file at `at` in a browser; `online` is whether the notebook's address can be reached. */
async function open(at, { online = true, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 2, acceptDownloads: true, ...options })
  const asked = [], errors = [], page = await context.newPage()
  page.on('request', request => { if (!/^(?:file|data|blob):/.test(request.url())) asked.push(request.url()) })
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await context.route(/^https?:/, route => online && route.request().url().includes(made.version) ? route.continue() : route.abort())
  await page.goto(pathToFileURL(at).href)
  if (online && options.javaScriptEnabled !== false) await page.locator('html[data-note=ready]').waitFor({ timeout: 15_000 })
  return { page, asked, errors, tap: locator => options.hasTouch ? locator.tap() : locator.click() }
}
/** What a reader sees of it. */
async function reads(page) {
  const main = page.locator('#page')
  assert.equal(await main.locator('h1').innerText(), 'How many beds to dig')
  assert.equal(await main.locator('.katex-display .mfrac').count() > 1, true, 'the formula is not set')
  assert.equal(await main.locator('.katex-error').count(), 0)
  assert.equal(await main.locator('table tbody tr').count(), 3)
  assert.equal(await main.locator('.footnotes li').count(), 1)
  assert.doesNotMatch(await page.locator('body').innerText(), /title:|data:image|End of the note|\$\$/)
  assert.equal(await page.title(), 'How many beds to dig')
}
const keepPicture = async (page, name) => { if (keep) await page.screenshot({ path: join(dir, `${engine}-${name}.png`), fullPage: true }) }

const places = page => page.locator('#page :is(h1, h2, table, .footnotes)').evaluateAll(nodes => nodes.filter(node => node.offsetHeight).map(node => Math.round(node.getBoundingClientRect().top + scrollY)))
const words = page => page.locator('.cm-content').first()
const state = page => page.locator('.note-state').innerText()
async function saves(page, name) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save' }).click()])
  assert.equal(download.suggestedFilename(), 'beds.md.html')
  await download.saveAs(join(dir, name))
  return join(dir, name)
}

test('opened from the disk without a network, it is the finished page, and says what needs one', async () => {
  const { page } = await open(path, { online: false })
  await reads(page)
  assert.deepEqual(await page.locator('#page img').evaluateAll(images => images.map(image => image.naturalWidth)), [320, 1])
  assert.equal(await page.evaluate(async () => { await document.fonts.ready; return [...document.fonts].some(({ family, status }) => /KaTeX_Math/.test(family) && status === 'loaded') }), true, 'the math has no font')
  await page.locator('summary').click()
  assert.ok(await page.getByText('Twice a week').isVisible())
  assert.equal(await page.locator('#tools').innerText(), 'Changing it on this page needs a connection.')
  await keepPicture(page, 'offline')
})

test('where no scripts run, as in a phone’s preview, it is the same page, and the notebook moves nothing in it', async () => {
  for (const [who, options] of [['phone', phone], ['laptop', {}]]) {
    const { page, asked } = await open(path, { javaScriptEnabled: false, ...options })
    await page.locator('#page h1').waitFor()
    assert.deepEqual(asked, [])
    const still = []
    for (const selector of ['h1', 'table', 'h2', '.footnotes']) still.push(Math.round((await page.locator(`#page ${selector}`).boundingBox()).y))
    await keepPicture(page, `no-scripts-${who}`)
    const { page: notebook, asked: loaded } = await open(path, options)
    assert.deepEqual(await places(notebook), still, `it moved on a ${who}`)
    assert.ok(loaded.every(address => address.includes(made.version)), loaded.join(' '))
  }
})

for (const [who, options] of [['phone', phone], ['laptop', {}]]) {
  test(`on a ${who}, a tap on a paragraph is enough to write in it, nothing else moves, and Save gives the same file with the change`, { timeout: 60_000 }, async () => {
    const { page, errors, tap } = await open(path, options)
    await reads(page)
    assert.equal(await state(page), '')
    // A note without code has no buttons for code.
    assert.equal(await page.getByRole('button', { name: /chunks|code/ }).filter({ visible: true }).count(), 0)
    const were = await places(page)
    await tap(page.locator('#page p', { hasText: 'Dig two' }).or(page.locator('#page p', { hasText: 'With' })).first())
    await words(page).waitFor()
    assert.deepEqual(await places(page), were, 'opening a paragraph moved the page')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('With **care** and $\\sigma^2$, the standard error is')
    await keepPicture(page, `writing-${who}`)
    assert.match(await state(page), who === 'phone' ? /^Not in the file yet$/ : /^Your changes aren’t in the file yet$/)
    await tap(page.locator('#page h1'))
    await page.locator('#page strong', { hasText: 'care' }).waitFor()
    const first = await saves(page, `saved-${who}.md.html`), text = readFileSync(first, 'utf8'), read = readNoteFile(text)
    assert.equal(await state(page), 'In the file you saved')
    assert.match(read.markdown, /With \*\*care\*\* and \$\\sigma\^2\$, the standard error is\n/)
    assert.equal(read.markdown.replace(/With \*\*care[^\n]*/, ''), readNoteFile(file).markdown.replace(/With \$[^\n]*/, ''), 'something else was changed')
    assert.equal(read.start, readNoteFile(file).markdown)
    assert.deepEqual(read.pictures, pictures)
    assert.doesNotMatch(text.slice(text.indexOf('<main'), text.indexOf('<style id="math">')), /nb-|cm-|data-nb/, 'the notebook is in the file')
    assert.ok(Math.abs(text.length - file.length) < 3000, `${text.length - file.length} characters were added`)
    const { page: still } = await open(first, { javaScriptEnabled: false })
    await reads(still)
    assert.equal(await still.locator('#page strong', { hasText: 'care' }).count(), 1)
    const { page: again } = await open(first, options)
    assert.equal(await state(again), '')
    assert.deepEqual(errors, [])
  })
}

test('a sentence changed in a text editor is on the page, and the rest is as it was', async () => {
  const changed = join(dir, 'beds-changed.md.html')
  writeFileSync(changed, file.replace('which nobody expected.', 'and **so they get** $\\sigma^2$ more, said my friend.').replace(/\n/g, '\r\n'))
  const { page, errors } = await open(changed)
  await page.locator('#page strong', { hasText: 'so they get' }).waitFor()
  await reads(page)
  assert.deepEqual(await page.locator('#page img').evaluateAll(images => images.map(image => image.naturalWidth)), [320, 1])
  assert.deepEqual(errors, [])
})

test('saved while somebody is still typing, the file’s page has the last words', { timeout: 60_000 }, async () => {
  const { page } = await open(path)
  await page.locator('#page p', { hasText: 'With' }).first().click()
  await words(page).waitFor()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('The very last words.')
  const saved = await saves(page, 'early.md.html')
  assert.match(readNoteFile(readFileSync(saved, 'utf8')).markdown, /The very last words\./)
  for (const javaScriptEnabled of [false, true]) await (await open(saved, { javaScriptEnabled })).page.locator('#page p', { hasText: 'The very last words.' }).waitFor()
})

test('what comes back from a chat shows what it changes before it does, and keeps the ID, the pictures and what is safe', { timeout: 60_000 }, async () => {
  const { page, errors } = await open(path)
  const markdown = readNoteFile(file).markdown, now = () => page.evaluate(() => window.noteNotebook.currentText())
  // As chats hand it back: in a fence, without the front matter, and with other signs around the formulas.
  const answer = '```markdown\n' + markdown.replace(/^---[^]*?---\n\n/, '').replace('ten beds', 'twelve beds').replace('$\\hat\\mu$ the', '\\(\\hat\\mu\\) the').replace('## Next', 'A new paragraph, from a chat.<img src="x" onerror="window.ran = 1">\n\n## Next').trimEnd() + '\n```\n'
  const drop = text => page.evaluate(text => {
    const transfer = new DataTransfer()
    transfer.setData('text/plain', text)
    for (const type of ['dragover', 'drop']) document.getElementById('page').dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, text)
  await drop(answer)
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  assert.deepEqual(await dialog.locator('del').allInnerTexts(), ['ten', '$\\hat\\mu$'])
  assert.deepEqual((await dialog.locator('ins').allInnerTexts()).slice(0, 2), ['twelve', '\\(\\hat\\mu\\)'])
  await keepPicture(page, 'changes')
  await dialog.getByRole('button', { name: 'Leave as it was' }).click()
  assert.equal(await now(), markdown)
  await drop(answer)
  await dialog.getByRole('button', { name: 'Make these changes' }).click()
  // After the fold, which is closed, and not in it.
  await page.locator('#page > :is(p, .nb-piece)', { hasText: 'A new paragraph' }).waitFor()
  assert.match(await now(), /^---\ntitle: How many beds to dig\nnote: k3f9-2mq8-[a-f\d]{6}\n---\n\n# How/)
  assert.doesNotMatch(await now(), /onerror/)
  assert.equal(await page.evaluate(() => window.ran), undefined)
  // Dragged out, it is the whole note and none of the pictures' data; pasted in again, it says so.
  const out = await page.evaluate(() => {
    const transfer = new DataTransfer()
    document.querySelector('.nb-bar [draggable=true]').dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }))
    return transfer.getData('text/plain')
  })
  assert.equal(out, await now())
  assert.doesNotMatch(out, /data:/)
  await page.getByRole('button', { name: 'Paste' }).click()
  await page.getByRole('textbox', { name: 'Paste the whole note here' }).fill(out)
  await dialog.getByText('It says the same as this one.').waitFor()
  await dialog.getByRole('button', { name: 'Close' }).click()
  // Undo takes it all back.
  await page.getByRole('button', { name: 'Undo' }).first().click()
  assert.equal(await now(), markdown)
  // But for the picture that isn't there.
  assert.deepEqual(errors.filter(error => !/ERR_FILE_NOT_FOUND|Failed to load resource/.test(error)), [])
})

test('a notebook that isn’t the one the file was made for is not let in, and the page stays', async () => {
  const real = serve
  serve = name => name === 'note.js' ? Buffer.concat([made.files.get(name), Buffer.from('\nwindow.ran = 1')]) : real(name)
  try {
    const context = await browser.newContext(), page = await context.newPage()
    await page.goto(pathToFileURL(path).href)
    await page.locator('#tools', { hasText: 'needs a connection' }).waitFor()
    assert.equal(await page.evaluate(() => window.ran), undefined)
    await reads(page)
  } finally { serve = real }
})

test('where somebody ended the note early by what they typed, the page says so and doesn’t save half of it', async () => {
  const cut = join(dir, 'beds-cut.md.html')
  writeFileSync(cut, file.replace('which nobody expected.', 'which </script> nobody expected.'))
  const context = await browser.newContext(), page = await context.newPage()
  await page.goto(pathToFileURL(cut).href)
  await page.getByText('which ends it there for a browser').waitFor()
  assert.equal(await page.getByRole('button', { name: 'Save' }).count(), 0)
  assert.match(readNoteFile(readFileSync(cut, 'utf8')).markdown, /which <\/script> nobody[^]*The seed packet/)
})
