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
import { readNoteFile, writeNoteFile } from '../packages/note-file/file.mjs'
import { withMath } from '../packages/note-file/fonts.mjs'
import { outgoing } from '../packages/note-file/outgoing.mjs'
import { buildNoteFileParts } from '../packages/note-file/parts.mjs'
import { note, own, photo, plot } from '../packages/note-file/test/example.mjs'

const keep = process.env.KEEP
const dir = keep || mkdtempSync(join(tmpdir(), 'note-file-')), engine = process.env.TLDA_TEST_BROWSER || 'chromium'
const path = join(dir, 'beds.md.html')
const address = (bytes, type) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`
const pictures = new Map([['beds-by-light.svg', address(plot, 'image/svg+xml')], ['corner.png', address(photo, 'image/png')]])
const { defaultBrowserType, ...phone } = playwright.devices['iPhone 13 Mini']
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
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
/** The buttons at the top are beside each other. */
async function apart(page) {
  const buttons = (await Promise.all((await page.locator('.nb-bar button:visible, .nb-bar [role=button]:visible, .nb-foot-phone > .nb-plus:visible').all()).map(button => button.boundingBox()))).filter(({ y }) => y < 60).sort((a, b) => a.x - b.x)
  assert.ok(buttons.length > 2 && buttons.every(({ x }, n) => !n || x >= buttons[n - 1].x + buttons[n - 1].width - 1), JSON.stringify(buttons))
}
const words = page => page.locator('.cm-content').first()
/** What it says at the top about the file, all of which can be read. */
const state = page => page.locator('.note-state').evaluate(node => {
  // With room to spare, as every phone's letters are a little different.
  const words = document.createRange()
  words.selectNodeContents(node)
  if (node.scrollWidth > node.clientWidth || (innerWidth < 600 && words.getBoundingClientRect().width > node.clientWidth - 10)) throw new Error(`“${node.textContent}” doesn’t fit: it needs ${Math.round(words.getBoundingClientRect().width)} pixels of ${node.clientWidth}, at ${getComputedStyle(node).font}`)
  return node.innerText
})
async function saves(page, name, from = 'beds.md.html') {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save', exact: true }).click()])
  assert.equal(download.suggestedFilename(), from)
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
    await words(page).selectText()
    await page.keyboard.type('With **care** and $\\sigma^2$, the standard error is')
    await keepPicture(page, `writing-${who}`)
    await apart(page)
    // Nothing of the notebook's lies over words of the page.
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#page > :is(p, h1, h2, ol), #page table')].filter(node => {
      const { left, top, right, bottom } = node.getBoundingClientRect()
      return top > 60 && bottom < innerHeight && [0.02, 0.5, 0.98].some(x => [4, (bottom - top) / 2, bottom - top - 4].some(y => { const at = document.elementFromPoint(left + (right - left) * x, top + y); return at?.closest('.nb-plus, .nb-tex-preview, .nb-bar') }))
    }).map(node => node.textContent.slice(0, 40))), [])
    assert.match(await state(page), who === 'phone' ? /^Not saved yet$/ : /^Your changes aren’t in the file yet$/)
    await tap(page.locator('#page h1'))
    await page.locator('#page strong', { hasText: 'care' }).waitFor()
    const first = await saves(page, `saved-${who}.md.html`), text = readFileSync(first, 'utf8'), read = readNoteFile(text)
    assert.equal(await state(page), who === 'phone' ? 'Saved. See Downloads' : 'Saved as a new file: check your downloads')
    assert.match(read.markdown, /With \*\*care\*\* and \$\\sigma\^2\$, the standard error is\n/)
    assert.equal(read.markdown.replace(/With \*\*care[^\n]*/, ''), readNoteFile(file).markdown.replace(/With \$[^\n]*/, ''), 'something else was changed')
    assert.deepEqual(read.which, readNoteFile(file).which)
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
  await words(page).selectText()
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
  assert.deepEqual(errors.filter(error => !/ERR_FILE_NOT_FOUND|Failed to load resource|Not allowed to load local resource/.test(error)), [])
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
  assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).count(), 0)
  assert.match(readNoteFile(readFileSync(cut, 'utf8')).markdown, /which <\/script> nobody[^]*The seed packet/)
})

test('closed without saving, what was written is there when the same file is opened again, and still said not to be in it', { timeout: 60_000 }, async () => {
  const context = await browser.newContext(phone), ready = async page => { await page.goto(pathToFileURL(path).href); await page.locator('html[data-note=ready]').waitFor(); return page }
  const page = await ready(await context.newPage())
  await page.locator('#page p', { hasText: 'With' }).first().tap()
  await words(page).waitFor()
  await words(page).selectText()
  await page.keyboard.type('Written and not saved.')
  await sleep(600)
  await page.close()
  const again = await ready(await context.newPage())
  await again.locator('#page p', { hasText: 'Written and not saved.' }).waitFor()
  assert.equal(await state(again), 'Not saved yet')
  const saved = await saves(again, 'later.md.html')
  assert.match(readNoteFile(readFileSync(saved, 'utf8')).markdown, /Written and not saved\./)
  // The file it was written in is as it was, and another one is its own.
  const other = await context.newPage()
  await other.goto(pathToFileURL(saved).href)
  await other.locator('html[data-note=ready]').waitFor()
  assert.equal(await state(other), '')
  await context.close()
})

/** A photo that says in its first bytes where it was taken, drawn by the browser: `left` and `right` are its halves. */
async function photoOf(page, left, right) {
  const jpeg = Buffer.from((await page.evaluate(([left, right]) => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 400, height: 200 }), pen = canvas.getContext('2d')
    for (const [at, color] of [[0, left], [200, right]]) { pen.fillStyle = color; pen.fillRect(at, 0, 200, 200) }
    return canvas.toDataURL('image/jpeg')
  }, [left, right])).split(',')[1], 'base64')
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, 16]), Buffer.from('taken at home.'), jpeg.subarray(2)])
}
const shownNames = text => [...text.matchAll(/data-name="([^"]*)"/g)].map(([, name]) => name)

test('only what the page shows is in the saved file: no photo that was taken out, and not what one was cut from', { timeout: 90_000 }, async () => {
  const { page, errors } = await open(path)
  const insert = async (name, buffer) => {
    await page.locator('#page p', { hasText: 'We counted' }).click()
    await words(page).waitFor()
    await page.keyboard.press('ControlOrMeta+End')
    await page.locator('.nb-ui input[type=file][accept="image/*"]:not([capture])').first().setInputFiles({ name, mimeType: 'image/jpeg', buffer })
    await page.waitForFunction(was => (window.noteNotebook.currentText().match(/photos\//g) || []).length > was, 0)
  }
  const text = () => page.evaluate(() => window.noteNotebook.currentText())
  await insert('whole.jpg', await photoOf(page, '#c00', '#00c'))
  const whole = /!\[[^\]]*\]\((photos\/[^)]+)\)(?:\{[^}]*\})?/.exec(await text())
  // In the file while it is on the page, without what the camera wrote in it.
  const first = readFileSync(await saves(page, 'with-photo.md.html'), 'utf8')
  assert.deepEqual(shownNames(first).sort(), ['beds-by-light.svg', 'corner.png', whole[1]].sort())
  assert.doesNotMatch(Buffer.from(readNoteFile(first).pictures.get(whole[1]).split(',')[1], 'base64').toString('latin1'), /taken at home/)
  // With a title, and beside an example of how to write it, which is only words.
  const example = `\`![Photo](${whole[1]})\``
  await page.evaluate(([path, example]) => window.noteNotebook.replace(`${window.noteNotebook.currentText().replace(`](${path})`, `](${path} "A bed")`)}\n${example}\n`), [whole[1], example])
  // Cut to its left half, and only that is kept.
  await page.evaluate(() => window.noteNotebook.close())
  await page.getByRole('button', { name: 'Insert', exact: true }).first().evaluate(node => node.click())
  await page.locator('.nb-tile').first().waitFor()
  await page.getByRole('button', { name: /^Crop Photo/ }).first().evaluate(node => node.click())
  const box = page.locator('.classroom-nb-crop-box'), frame = page.locator('.classroom-nb-crop-canvas')
  await box.waitFor()
  await keepPicture(page, 'crop')
  const all = await frame.boundingBox()
  for (const [handle, to] of [['e', 0.4], ['w', 0.1]]) {
    const { x, y, width, height } = await box.locator(`[data-handle=${handle}]`).boundingBox()
    await page.mouse.move(x + width / 2, y + height / 2)
    await page.mouse.down()
    await page.mouse.move(all.x + all.width * to, y + height / 2, { steps: 4 })
    await page.mouse.up()
  }
  assert.equal(await page.getByRole('button', { name: /^(Prev|Next|Previous|Save crop)/ }).filter({ visible: true }).count(), 0)
  const before = await text()
  await page.getByRole('button', { name: 'Crop', exact: true }).click()
  // It takes the photo's place, and one Undo brings that back.
  await page.waitForFunction(was => window.noteNotebook.currentText() !== was, before)
  const after = await text()
  const cutName = /\]\((photos\/\S+) "A bed"\)/.exec(after)[1]
  assert.notEqual(cutName, whole[1])
  assert.equal(after, before.replace(`](${whole[1]} "A bed")`, `](${cutName} "A bed")`))
  assert.ok(after.includes(example))
  await page.getByRole('button', { name: 'Undo', exact: true }).first().evaluate(node => node.click())
  assert.equal(await text(), before)
  await page.evaluate(after => window.noteNotebook.replace(after), after)
  const at = await saves(page, 'with-crop.md.html'), saved = readFileSync(at, 'utf8'), cut = cutName
  assert.notEqual(cut, whole[1])
  assert.deepEqual(shownNames(saved).sort(), ['beds-by-light.svg', 'corner.png', cut].sort())
  assert.equal(saved.match(/data:image\//g).length, 3, 'there is another picture in the file')
  assert.doesNotMatch(saved, /<template/)
  // Opened by somebody else, offline, it has the cut and nothing blue.
  const { page: offline } = await open(at, { online: false })
  const colors = await offline.locator(`#page img[data-name="${cut}"]`).evaluate(async image => {
    await image.decode()
    const canvas = Object.assign(document.createElement('canvas'), { width: image.naturalWidth, height: image.naturalHeight }), pen = canvas.getContext('2d')
    pen.drawImage(image, 0, 0)
    const { data } = pen.getImageData(0, 0, canvas.width, canvas.height)
    let blue = 0, red = 0
    for (let at = 0; at < data.length; at += 4) { if (data[at + 2] > 128) blue++; if (data[at] > 128) red++ }
    return { blue, red: red > 0 }
  })
  assert.deepEqual(colors, { blue: 0, red: true })
  // A photo added to it later doesn't take the name, and the place, of the one it came with.
  const { page: later } = await open(at)
  await later.locator('#page p', { hasText: 'We counted' }).click()
  await words(later).waitFor()
  await later.locator('.nb-ui input[type=file][accept="image/*"]:not([capture])').first().setInputFiles({ name: 'b.jpg', mimeType: 'image/jpeg', buffer: await photoOf(later, '#0c0', '#0c0') })
  await later.waitForFunction(() => (window.noteNotebook.currentText().match(/photos\//g) || []).length > 2)
  assert.equal(new Set((await later.evaluate(() => window.noteNotebook.currentText())).replace(example, '').match(/photos\/[\w.-]+/g)).size, 2)
  assert.deepEqual(errors, [])
})

test('a download that was canceled isn’t said to be saved, and nothing written is lost by it', { timeout: 60_000 }, async () => {
  const { page } = await open(path)
  await page.locator('#page p', { hasText: 'With' }).first().click()
  await words(page).waitFor()
  await words(page).selectText()
  await page.keyboard.type('Canceled at first.')
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save', exact: true }).click()])
  await download.cancel()
  assert.match(await state(page), /check your downloads/)
  await sleep(600)
  await page.reload()
  await page.locator('html[data-note=ready]').waitFor()
  assert.equal(await state(page), 'Your changes aren’t in the file yet')
  await page.locator('#page p', { hasText: 'Canceled at first.' }).waitFor()
})

test('where the browser keeps nothing, it says that the changes are only in this tab, until they are saved', { timeout: 60_000 }, async () => {
  const context = await browser.newContext(), page = await context.newPage()
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', { value: { open() { throw new Error('Not here') } } })
    Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError') }
  })
  await page.goto(pathToFileURL(path).href)
  await page.locator('html[data-note=ready]').waitFor()
  await page.locator('#page p', { hasText: 'With' }).first().click()
  await words(page).waitFor()
  await page.keyboard.type('Only here. ')
  await page.locator('.note-state', { hasText: 'Your changes are only in this tab until you save them' }).waitFor()
  await sleep(600)
  assert.match(await state(page), /only in this tab/)
  await saves(page, 'only-here.md.html')
  assert.match(await state(page), /check your downloads/)
  // Nobody knows whether it was kept, so closing asks.
  const asked = page.waitForEvent('dialog')
  void page.close({ runBeforeUnload: true })
  const dialog = await asked
  assert.equal(dialog.type(), 'beforeunload')
  await dialog.accept()
})

test('a friend’s file dropped in brings its pictures, beside the ones here', { timeout: 60_000 }, async () => {
  const other = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 50 50" width="50" height="50"><path d="M0 0h50v50z"/></svg>`
  const theirs = file.replace(pictures.get('beds-by-light.svg'), address(other, 'image/svg+xml'))
  const { page } = await open(path)
  await page.evaluate(text => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([text], 'beds.md.html', { type: 'text/html' }))
    document.getElementById('page').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, theirs)
  const dialog = page.getByRole('dialog')
  await dialog.locator('img').waitFor()
  await keepPicture(page, 'their-picture')
  await dialog.getByRole('button', { name: 'Make these changes' }).click()
  const widths = () => page.locator('#page img').evaluateAll(images => images.map(image => image.naturalWidth))
  await page.waitForFunction(() => document.querySelector('#page img').naturalWidth === 50)
  // The new one is there in place of the other, and once.
  assert.deepEqual(await widths(), [50, 1])
  const read = readNoteFile(readFileSync(await saves(page, 'theirs.md.html'), 'utf8'))
  const [name] = [...read.pictures.keys()]
  assert.match(name, /^beds-by-light-[\da-f]{8}\.svg$/)
  assert.deepEqual([...read.pictures], [[name, address(other, 'image/svg+xml')], ['corner.png', pictures.get('corner.png')]])
  await page.getByRole('button', { name: 'Undo' }).first().click()
  await page.waitForFunction(() => document.querySelector('#page img').naturalWidth === 320)
  assert.deepEqual(await widths(), [320, 1])
  await page.evaluate(text => window.noteNotebook.replace(text), read.markdown)
  // That download was lost, and the file it was made from is opened again: its picture is there, and goes into the next one.
  await sleep(600)
  await page.reload()
  await page.locator('html[data-note=ready]').waitFor()
  await page.waitForFunction(() => document.querySelector('#page img').naturalWidth === 50)
  assert.deepEqual([...readNoteFile(readFileSync(await saves(page, 'theirs-again.md.html'), 'utf8')).pictures], [...read.pictures])
})

test('two people’s first photos, called the same, are both there', { timeout: 60_000 }, async () => {
  const withPhoto = async (page, color) => {
    await page.locator('#page p', { hasText: 'We counted' }).click()
    await words(page).waitFor()
    await page.locator('.nb-ui input[type=file][accept="image/*"]:not([capture])').first().setInputFiles({ name: 'a.jpg', mimeType: 'image/jpeg', buffer: await photoOf(page, color, color) })
    await page.locator('#page img[alt^="Photo"]').waitFor()
  }
  const { page: friend } = await open(path), { page } = await open(path)
  await withPhoto(friend, '#c00')
  const theirs = readFileSync(await saves(friend, 'friend.md.html'), 'utf8')
  // Mine isn't saved yet when theirs is dropped in.
  await withPhoto(page, '#00c')
  const mine = /!\[[^\]]*\]\(photos\/[^)]+\)/.exec(await page.evaluate(() => window.noteNotebook.currentText()))[0]
  assert.equal(mine, /!\[[^\]]*\]\(photos\/[^)]+\)/.exec(readNoteFile(theirs).markdown)[0], 'the two are not called the same, so this tries nothing')
  await page.evaluate(text => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([text], 'beds.md.html', { type: 'text/html' }))
    document.getElementById('page').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, theirs)
  await page.getByRole('dialog').getByRole('button', { name: 'Make these changes' }).click()
  // And mine is put back beside it.
  await page.evaluate(mine => window.noteNotebook.replace(`${window.noteNotebook.currentText()}\n${mine}\n`), mine)
  const at = await saves(page, 'both.md.html'), { page: seen } = await open(at, { online: false })
  const colors = await seen.locator('#page img[data-name^="photos/"]').evaluateAll(images => Promise.all(images.map(async image => {
    await image.decode()
    const pen = Object.assign(document.createElement('canvas'), { width: 9, height: 9 }).getContext('2d')
    pen.drawImage(image, 0, 0)
    const [red, , blue] = pen.getImageData(4, 4, 1, 1).data
    return red > blue ? 'red' : 'blue'
  })))
  assert.deepEqual(colors, ['red', 'blue'])
})

test('math that was written later is set in the saved file without scripts, with its letters or without a connection', { timeout: 90_000 }, async () => {
  const plain = join(dir, 'plain.md.html')
  const parts = withMath(await buildNoteFileParts()), load = loadFrom(`http://127.0.0.1:${server.address().port}`, made)
  writeFileSync(plain, writeNoteFile({ markdown: '# Plain\n\nNo math here.\n', parts, load }))
  const real = serve, fonts = page => page.evaluate(async () => { await document.fonts.ready; return [...document.fonts].filter(({ status }) => status === 'loaded').map(({ family }) => family) })
  const write = async (at, hasText, tex, name) => {
    const { page } = await open(at)
    await page.locator('#page p', { hasText }).first().click()
    await words(page).waitFor()
    await words(page).selectText()
    await page.keyboard.type(tex)
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save', exact: true }).click()])
    await download.saveAs(join(dir, name))
    return (await open(join(dir, name), { javaScriptEnabled: false })).page
  }
  const withLetters = await write(path, 'With', 'Now $\\mathfrak{g}$ too.', 'letters.md.html')
  await withLetters.locator('#page .katex .mathfrak').waitFor()
  assert.ok((await fonts(withLetters)).includes('KaTeX_Fraktur'), 'the new letters have no font')
  serve = name => /math-in-file/.test(name) ? null : real(name)
  try {
    const without = await write(plain, 'No math', 'Now $x^2$.', 'without.md.html')
    await without.locator('#page math').waitFor()
    assert.equal(await without.locator('.katex-html').count(), 0, 'it is there twice without its styles')
    assert.equal(await without.locator('#page p').innerText().then(text => text.normalize('NFKC').replace(/\s/g, '')), 'Nowx2.')
  } finally { serve = real }
  const withAll = await write(plain, 'No math', 'Now $x^2$.', 'with.md.html')
  assert.ok((await fonts(withAll)).includes('KaTeX_Math'))
})

test('code in a note stands where it stood, runs, says so right away, and its result is in the saved file', { timeout: 100_000 }, async t => {
  const at = join(dir, 'code.md.html')
  writeFileSync(at, writeNoteFile({ markdown: '# Code\n\n```{r}\nbeds <- c(3, 5, 2)\nmean(beds)\n```\n\nAfter it.\n\n```{r}\nbarplot(beds)\n```\n\n## The end\n', parts: withMath(await buildNoteFileParts()), load: loadFrom(`http://127.0.0.1:${server.address().port}`, made) }))
  for (const [who, options] of [['phone', phone], ['laptop', {}]]) {
    const { page: still } = await open(at, { javaScriptEnabled: false, ...options }), stood = []
    for (const selector of ['h1', 'h2']) stood.push(Math.round((await still.locator(`#page ${selector}`).boundingBox()).y))
    await keepPicture(still, `code-no-scripts-${who}`)
    const { page, asked } = await open(at, options)
    await keepPicture(page, `code-${who}`)
    assert.deepEqual(await places(page), stood, `it moved on a ${who}`)
    assert.ok(asked.every(address => address.includes(made.version)), asked.join(' '))
    assert.equal(await page.getByRole('button', { name: /Vim/ }).count(), 0)
    // R is somebody else's server, and asked only now. Without it there is a word about it.
    if (who === 'phone') {
      await page.locator('.nb-code').first().tap()
      await words(page).waitFor()
      await apart(page)
      await page.locator('.cell').first().getByRole('button', { name: 'Run', exact: true }).tap()
    } else await page.getByRole('button', { name: 'Run all chunks' }).click()
    await page.locator('.nb-output', { hasText: /\S/ }).first().waitFor({ timeout: 4000 })
    assert.equal(await page.locator('.nb-output').first().innerText(), 'R didn’t load. Running code needs a connection.')
    await keepPicture(page, `code-no-r-${who}`)
    // That it went wrong is no result, and not in the file.
    assert.equal(await state(page), '')
    assert.doesNotMatch(readFileSync(await saves(page, `no-r-${who}.md.html`, 'code.md.html'), 'utf8'), /R didn’t load/)
    assert.match(await state(page), who === 'phone' ? /^Saved\. See Downloads$/ : /check your downloads/)
  }
  const proxy = process.env.HTTPS_PROXY && { server: process.env.HTTPS_PROXY }
  const context = await browser.newContext({ acceptDownloads: true, ignoreHTTPSErrors: true, ...(proxy ? { proxy: { ...proxy, bypass: '127.0.0.1' } } : {}) }), page = await context.newPage()
  if (!await context.request.get('https://webr.r-wasm.org/v0.5.8/webr.mjs').then(answer => answer.ok(), () => false)) { t.diagnostic('R’s server can’t be reached from here, so running it was not tried'); return }
  const said = []
  for (const event of ['console', 'pageerror', 'requestfailed']) page.on(event, what => said.push(`${event}: ${String(what.message || what.text?.() || `${what.url?.()} ${what.failure?.()?.errorText}`).slice(0, 300)}`))
  await page.goto(pathToFileURL(at).href)
  await page.locator('html[data-note=ready]').waitFor()
  await page.getByRole('button', { name: 'Run all chunks' }).click()
  await page.locator('.nb-working', { hasText: 'Starting R…' }).waitFor()
  await page.locator('.nb-output', { hasText: '[1] 3.333333' }).waitFor({ timeout: 60_000 })
  await page.locator('.nb-output img').waitFor().catch(async error => {
    const there = await page.locator('.nb-working, .nb-output, .nb-notice').evaluateAll(nodes => nodes.map(node => node.outerHTML.slice(0, 600)))
    throw new Error(`The plot isn’t there. On the page: ${JSON.stringify(there)}. In the console: ${JSON.stringify(said)}`, { cause: error })
  })
  await keepPicture(page, 'code-ran')
  assert.equal(await page.getByText('Put in answer').count(), 0)
  await page.getByText('Put in note').first().waitFor({ state: 'attached' })
  assert.equal(await state(page), 'These results aren’t in the file yet')
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save', exact: true }).click()])
  await download.saveAs(join(dir, 'ran.md.html'))
  for (const options of [{ javaScriptEnabled: false }, {}]) {
    const { page } = await open(join(dir, 'ran.md.html'), options)
    await page.getByText('[1] 3.333333').waitFor()
    assert.ok(await page.locator('.cell img').evaluate(image => image.naturalWidth) > 100)
    await keepPicture(page, options.javaScriptEnabled === false ? 'ran-no-scripts' : 'ran')
  }
  assert.equal(readNoteFile(readFileSync(join(dir, 'ran.md.html'), 'utf8')).markdown, readNoteFile(readFileSync(at, 'utf8')).markdown)
})

test('a portrait from a phone stands upright in the saved file, without where it was taken', { timeout: 60_000 }, async () => {
  const { page } = await open(path)
  // As an iPhone writes it: the picture lies on its side, and its Exif says which way is up, and where it was.
  const lying = await photoOf(page, '#c00', '#00c'), body = Buffer.from('MM\0*\0\0\0\x08\0\x02\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\x01\x0f\0\x02\0\0\0\x06\0\0\0\x26\0\0\0\0Apple\0GPS 52.5 N', 'latin1')
  const exif = Buffer.concat([Buffer.from([0xff, 0xe1, 0, body.length + 8]), Buffer.from('Exif\0\0'), body])
  const portrait = Buffer.concat([lying.subarray(0, 2), exif, lying.subarray(2)])
  await page.locator('#page p', { hasText: 'We counted' }).click()
  await words(page).waitFor()
  await page.locator('.nb-ui input[type=file][accept="image/*"]:not([capture])').first().setInputFiles({ name: 'portrait.jpg', mimeType: 'image/jpeg', buffer: portrait })
  await page.waitForFunction(() => /photos\//.test(window.noteNotebook.currentText()))
  const at = await saves(page, 'portrait.md.html'), data = [...readNoteFile(readFileSync(at, 'utf8')).pictures].find(([name]) => /^photos\//.test(name))[1]
  assert.doesNotMatch(Buffer.from(data.split(',')[1], 'base64').toString('latin1'), /Apple|GPS|taken at home/)
  const seen = async (page, src) => page.evaluate(async src => {
    const image = Object.assign(new Image(), { src })
    await image.decode()
    const canvas = Object.assign(document.createElement('canvas'), { width: image.naturalWidth, height: image.naturalHeight }), pen = canvas.getContext('2d')
    pen.drawImage(image, 0, 0)
    const at = y => [...pen.getImageData(canvas.width / 2, y, 1, 1).data].map(value => value > 128 ? 1 : 0).slice(0, 3).join('')
    return [image.naturalWidth, image.naturalHeight, at(20), at(canvas.height - 20)]
  }, src)
  // Upright: the left half is on top.
  assert.deepEqual(await seen(page, `data:image/jpeg;base64,${portrait.toString('base64')}`), [200, 400, '100', '001'])
  assert.deepEqual(await seen(page, data), [200, 400, '100', '001'])
  const { page: offline } = await open(at, { online: false })
  const size = image => [image.naturalWidth, image.naturalHeight, image.offsetWidth]
  assert.deepEqual(await offline.locator('#page img[data-name^="photos/"]').evaluate(size), [200, 400, 200])
  assert.deepEqual(await page.locator('#page img[alt^="Photo"]').evaluate(size), [200, 400, 200])
})

test('a photo that is pasted in with the Markdown, or typed there, is saved without where it was taken', { timeout: 60_000 }, async () => {
  const { page } = await open(path), photo = `data:image/jpeg;base64,${(await photoOf(page, '#c00', '#00c')).toString('base64')}`
  const told = address => /taken at home/.test(Buffer.from(address.split(',')[1], 'base64').toString('latin1'))
  assert.ok(told(photo))
  const now = () => page.evaluate(() => window.noteNotebook.currentText()), pasted = `${await now()}\n![A bed](${photo})\n`
  await page.getByRole('button', { name: 'Paste' }).click()
  await page.getByRole('textbox', { name: 'Paste the whole note here' }).fill(pasted)
  await page.getByRole('dialog').getByRole('button', { name: 'Make these changes' }).click()
  await page.locator('#page img[alt="A bed"]').waitFor()
  // And one that got in without being shown first.
  await page.evaluate(more => window.noteNotebook.replace(window.noteNotebook.currentText() + more), `\n![Another](${photo})\n`)
  const at = await saves(page, 'pasted.md.html'), file = readFileSync(at, 'utf8'), all = file.match(/data:image\/jpeg;base64,[\w+/=]+/g)
  assert.equal(all.length, 4, 'two in the Markdown, and two on the page')
  assert.deepEqual(all.map(told), [false, false, false, false])
  const { page: offline } = await open(at, { online: false })
  assert.deepEqual(await offline.locator('#page img[alt]').evaluateAll(images => images.slice(-2).map(image => image.naturalWidth)), [400, 400])
  assert.match(await state(page), /check your downloads/)
})
