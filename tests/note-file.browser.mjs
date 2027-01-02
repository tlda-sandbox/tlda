// A note file the way somebody without tlda has it: opened from their disk, with
// no network, in a preview that runs no scripts, and after they changed the text.
// TLDA_TEST_BROWSER=webkit does it in Safari's engine; --keep <folder> leaves the files and pictures of them.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as playwright from 'playwright'
import { readNoteFile, toBase64, writeNoteFile } from '../packages/note-file/file.mjs'
import { outgoing } from '../packages/note-file/outgoing.mjs'
import { withMath } from '../packages/note-file/fonts.mjs'
import { buildNoteFileParts } from '../packages/note-file/parts.mjs'
import { note, own, photo, plot } from '../packages/note-file/test/example.mjs'

const keep = process.env.KEEP
const dir = keep || mkdtempSync(join(tmpdir(), 'note-file-')), engine = process.env.TLDA_TEST_BROWSER || 'chromium'
const path = join(dir, 'beds.md.html')
const address = (bytes, type) => `data:${type};base64,${toBase64(new Uint8Array(Buffer.from(bytes)))}`
let browser, file
before(async () => {
  mkdirSync(dir, { recursive: true })
  const { markdown } = outgoing(note, { id: 'k3f9-2mq8', own })
  file = writeNoteFile({ markdown, parts: withMath(await buildNoteFileParts()), pictures: new Map([['beds-by-light.svg', address(plot, 'image/svg+xml')], ['corner.png', address(photo, 'image/png')]]) })
  writeFileSync(path, file)
  browser = await playwright[engine].launch()
})
after(async () => { await browser?.close(); if (!keep) rmSync(dir, { recursive: true, force: true }) })

async function open(at, options = {}) {
  const context = await browser.newContext({ viewport: { width: 900, height: 1200 }, deviceScaleFactor: 2, ...options })
  const asked = [], errors = [], page = await context.newPage()
  page.on('request', request => { if (!/^(?:file|data|blob):/.test(request.url())) asked.push(request.url()) })
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await context.route(/^https?:/, route => route.abort())
  // Playwright's WebKit opens nothing while it is offline, a file on the disk either.
  if (engine !== 'webkit') await context.setOffline(true)
  await page.goto(pathToFileURL(at).href)
  return { page, asked, errors }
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

test('opened from the disk without a network, it is the finished page', async () => {
  const { page, asked, errors } = await open(path)
  await reads(page)
  assert.deepEqual(await page.locator('#page img').evaluateAll(images => images.map(image => image.naturalWidth)), [320, 1])
  assert.equal(await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('16px KaTeX_Math') && [...document.fonts].some(({ family, status }) => /KaTeX_Math/.test(family) && status === 'loaded') }), true, 'the math has no font')
  assert.equal(await page.evaluate(() => typeof window.noteFile), 'undefined', 'it was made again for nothing')
  await page.locator('summary').click()
  assert.ok(await page.getByText('Twice a week').isVisible())
  assert.deepEqual([asked, errors], [[], []])
  await keepPicture(page, 'page')
})

test('where no scripts run, as in a phone’s preview, it is the same page', async () => {
  const { page, asked } = await open(path, { javaScriptEnabled: false, ...(({ defaultBrowserType, ...phone }) => phone)(playwright.devices['iPhone 13']) })
  await page.locator('#page h1').waitFor()
  assert.equal(await page.locator('#page .katex-display').count(), 1)
  assert.ok((await page.locator('#page img').first().boundingBox()).width > 250)
  assert.deepEqual(asked, [])
  await keepPicture(page, 'no-scripts-phone')
})

test('a sentence changed in a text editor is on the page, and the rest is as it was', async () => {
  const changed = join(dir, 'beds-changed.md.html')
  writeFileSync(changed, file.replace('which nobody expected.', 'and **so they get** $\\sigma^2$ more, said my friend.').replace(/\n/g, '\r\n'))
  const { page, errors } = await open(changed)
  await page.locator('#page strong', { hasText: 'so they get' }).waitFor()
  await reads(page)
  assert.equal(await page.locator('#page .katex').count(), 4)
  assert.deepEqual(await page.locator('#page img').evaluateAll(images => images.map(image => image.naturalWidth)), [320, 1])
  assert.deepEqual(errors, [])
  const read = readNoteFile(readFileSync(changed, 'utf8'))
  assert.match(read.markdown, /said my friend/)
  assert.doesNotMatch(read.start, /said my friend/)
  await keepPicture(page, 'changed')
})

test('made again from the same words, the page is the one that went out', async () => {
  const { page } = await open(path)
  const [out, again] = await page.evaluate(async () => {
    const main = document.getElementById('page'), out = main.innerHTML
    main.dataset.of = ''
    document.dispatchEvent(new Event('DOMContentLoaded'))
    for (let tries = 0; !main.dataset.of && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 50))
    return [out.trim(), main.innerHTML.trim()]
  })
  assert.equal(again, out)
})

/** What the page would save, as a file on the disk. */
async function saves(page, name) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save' }).click()])
  assert.equal(download.suggestedFilename(), 'beds.md.html')
  await download.saveAs(join(dir, name))
  return join(dir, name)
}

for (const [where, options] of [['a laptop', {}], ['a phone', (({ defaultBrowserType, ...phone }) => phone)(playwright.devices['iPhone 13'])]]) {
  test(`on ${where}, somebody changes the note on its own page, and saves the same file with the change`, async () => {
    const { page, errors } = await open(path, { acceptDownloads: true, ...options })
    await page.getByRole('button', { name: 'Edit' }).click()
    const area = page.getByRole('textbox', { name: 'The note in Markdown' })
    assert.equal(await area.inputValue(), readNoteFile(file).markdown, 'it shows something else than is in the file')
    await keepPicture(page, `edit-${where.slice(2)}`)
    // Nothing of the page lies over the text, as its formulas would.
    assert.deepEqual(await area.evaluate(area => {
      const { left, top, width, height } = area.getBoundingClientRect(), over = new Set()
      for (let x = 5; x < width; x += 20) for (let y = 5; y < height; y += 10) { const at = document.elementFromPoint(left + x, top + y); if (at !== area) over.add(at.className || at.tagName) }
      return [...over]
    }), [])
    await area.fill((await area.inputValue()).replace('which nobody expected.', 'which **Bo** expected.').replace(/!\[Bars[^\n]*\n/, ''))
    await page.locator('#page strong', { hasText: 'Bo' }).waitFor({ state: 'attached' })
    const first = await saves(page, `saved-${where.slice(2)}.md.html`)
    await page.getByRole('button', { name: 'Done' }).click()
    assert.ok(await page.locator('#page h1').isVisible())

    // It is the same kind of file: finished without scripts, and nothing of the editor in it.
    const text = readFileSync(first, 'utf8'), read = readNoteFile(text)
    assert.match(read.markdown, /which \*\*Bo\*\* expected/)
    assert.equal(read.start, readNoteFile(file).markdown)
    assert.ok(read.pictures.has('beds-by-light.svg'), 'a picture that was taken out of the text is gone')
    assert.doesNotMatch(text.slice(0, text.indexOf('<script id="opener">')), /note-open|note-edit|<textarea/)
    assert.ok(Math.abs(text.length - file.length) < 3000, `${text.length - file.length} characters were added`)
    const still = (await open(first, { javaScriptEnabled: false })).page
    assert.equal(await still.locator('#page strong', { hasText: 'Bo' }).count(), 1)
    await reads(still)

    // And it can be changed again, the picture put back with its line.
    const again = (await open(first, { acceptDownloads: true })).page
    await again.getByRole('button', { name: 'Edit' }).click()
    await again.getByRole('textbox', { name: 'The note in Markdown' }).fill(read.markdown.replace('With $', '![Bars](beds-by-light.svg)\n\nWith $'))
    await again.waitForFunction(() => document.querySelector('#page img')?.naturalWidth === 320)
    assert.deepEqual(errors, [])
  })
}

test('what comes back from a chat shows what it changes before it does, and keeps the ID and the pictures', async () => {
  const { page, errors } = await open(path)
  const markdown = readNoteFile(file).markdown
  // As chats hand it back: in a fence, without the front matter, and with other signs around the formulas.
  const answer = '```markdown\n' + markdown.replace(/^---[^]*?---\n\n/, '').replace('ten beds', 'twelve beds').replace('$\\hat\\mu$ the', '\\(\\hat\\mu\\) the').replace('## Next', 'A new paragraph, from a chat.\n\n## Next').trimEnd() + '\n```\n'
  const drop = text => page.evaluate(text => {
    const transfer = new DataTransfer()
    transfer.setData('text/plain', text)
    for (const type of ['dragover', 'drop']) document.getElementById('page').dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, text)
  await drop(answer)
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  assert.deepEqual(await dialog.locator('ins').allInnerTexts(), ['twelve', '\\(\\hat\\mu\\)', 'A new paragraph, from a chat.'])
  assert.deepEqual(await dialog.locator('del').allInnerTexts(), ['ten', '$\\hat\\mu$'])
  await keepPicture(page, 'changes')
  const area = page.getByRole('textbox', { name: 'The note in Markdown' })
  await dialog.getByRole('button', { name: 'Leave as it was' }).click()
  assert.equal(await area.inputValue(), markdown)
  await drop(answer)
  await dialog.getByRole('button', { name: 'Make these changes' }).click()
  assert.match(await area.inputValue(), /^---\ntitle: How many beds to dig\nnote: k3f9-2mq8-[a-f\d]{6}\n---\n\n# How/)
  await page.locator('#page p', { hasText: 'A new paragraph' }).waitFor()
  await reads(page)
  assert.equal(await page.locator('#page .katex').count(), 3)
  // Dragged out, it is the whole note and none of the pictures' data.
  const out = await page.evaluate(() => {
    const transfer = new DataTransfer()
    document.querySelector('#note-edit [draggable=true]').dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }))
    return transfer.getData('text/plain')
  })
  assert.equal(out, await area.inputValue())
  assert.doesNotMatch(out, /data:/)
  // Without leave to read the clipboard, there is a place to paste.
  await page.getByRole('button', { name: 'Paste' }).click()
  await page.getByRole('textbox', { name: 'Paste the text here' }).fill(out)
  await dialog.getByText('It says the same as this one.').waitFor()
  assert.deepEqual(errors, [])
})

test('where somebody ended the note early by what they typed, the page says so and doesn’t save half of it', async () => {
  const cut = join(dir, 'beds-cut.md.html')
  writeFileSync(cut, file.replace('which nobody expected.', 'which </script> nobody expected.'))
  const { page } = await open(cut)
  await page.getByText('which ends it there for a browser').waitFor()
  assert.equal(await page.getByRole('button', { name: 'Edit' }).count(), 0)
  assert.match(readNoteFile(readFileSync(cut, 'utf8')).markdown, /which <\/script> nobody[^]*The seed packet/)
})

test('saved before the page has caught up with the typing, the file’s page has the last words all the same', async () => {
  const slowed = join(dir, 'beds.md.html')
  const { page, errors } = await open(slowed, { acceptDownloads: true })
  await page.getByRole('button', { name: 'Edit' }).click()
  // The very first change, with the program that makes the page still packed, and then one more.
  for (const [time, words] of [['first', 'which Bo expected.'], ['second', 'which Bo and Flo expected.']]) {
    const [download] = await Promise.all([page.waitForEvent('download'), page.evaluate(words => {
      const area = document.querySelector('#note-edit textarea')
      area.value = area.value.replace(/which [^.]* expected\./, words)
      area.dispatchEvent(new Event('input'))
      ;[...document.querySelectorAll('#note-edit button')].find(({ textContent }) => textContent === 'Save').click()
    }, words)])
    const saved = join(dir, `early-${time}.md.html`)
    await download.saveAs(saved)
    assert.ok(readNoteFile(readFileSync(saved, 'utf8')).markdown.includes(words))
    for (const javaScriptEnabled of [false, true]) {
      const { page: again } = await open(saved, { javaScriptEnabled })
      await again.locator('#page p', { hasText: words }).waitFor({ timeout: 5000 })
      await again.close()
    }
  }
  // Where the page can't be made, the file doesn't say that it was.
  await page.evaluate(() => {
    window.noteFile.renderNote = () => { throw new Error('made up') }
    const area = document.querySelector('#note-edit textarea')
    area.value += '\nA last line.\n'
    area.dispatchEvent(new Event('input'))
  })
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save' }).click()])
  const text = readFileSync(await download.path(), 'utf8'), last = join(dir, 'early-last.md.html')
  writeFileSync(last, text)
  await (await open(last)).page.locator('#page p', { hasText: 'A last line.' }).waitFor()
  assert.deepEqual(errors.filter(error => !/made up/.test(error)), [])
})
