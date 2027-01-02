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
