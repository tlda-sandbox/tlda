#!/usr/bin/env node
// Reads and edits the extension's own example in a real browser, rendered by
// plain `quarto render`. Needs Quarto, R with knitr, and Playwright.
//   node packages/tlda-notebook/test/notebook.browser.mjs [--with-r]
// --with-r also runs a chunk, which downloads webR.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve } from 'node:path'
import { buildNotebook } from '../build.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const extension = resolve(import.meta.dirname, '../../../extensions/tlda-notebook')
const work = mkdtempSync(join(tmpdir(), 'tlda-notebook-'))
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.csv': 'text/csv' }
let browser, server
const step = async (name, run) => { await run(); console.log(`ok  ${name}`) }

try {
  await buildNotebook()
  for (const name of ['_extensions', '_quarto.yml', 'example.qmd', 'data.csv']) cpSync(join(extension, name), join(work, name), { recursive: true })
  const source = readFileSync(join(work, 'example.qmd'), 'utf8')
  execFileSync('quarto', ['render', 'example.qmd'], { cwd: work, stdio: 'pipe' })
  server = createServer((request, response) => {
    try {
      const file = join(work, normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname)))
      const bytes = readFileSync(file)
      response.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' }).end(bytes)
    } catch { response.writeHead(404).end() }
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  browser = await chromium.launch(process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1' } } : {})
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const faults = []
  page.on('pageerror', error => faults.push(error.message))
  const load = async () => {
    await page.goto(`http://127.0.0.1:${server.address().port}/example.html`)
    await page.waitForFunction(() => document.documentElement.dataset.tldaNotebook === 'ready')
    await page.waitForTimeout(300)
  }
  const text = () => page.evaluate(() => window.tldaNotebook.currentText())
  const open = () => page.evaluate(() => window.tldaNotebook.active && { text: window.tldaNotebook.active.editor.text, caret: window.tldaNotebook.active.editor.caret })
  const top = locator => locator.evaluate(node => node.getBoundingClientRect().top)
  await load()
  const prose = page.locator('main p', { hasText: 'Click any piece' })
  const after = page.locator('main p', { hasText: 'measures spread' })
  const locked = page.locator('main p', { hasText: 'This paragraph is locked' })
  const cell = page.locator('.nb-cell')

  await step('opening the page changes nothing', async () => assert.equal(await text(), source))
  await step('dragging selects and opens nothing; a click then only clears it', async () => {
    const box = await prose.boundingBox()
    await page.mouse.move(box.x + 5, box.y + 10); await page.mouse.down(); await page.mouse.move(box.x + 200, box.y + 10, { steps: 4 }); await page.mouse.up()
    assert.ok(await page.evaluate(() => getSelection().toString().length) > 5)
    assert.equal(await open(), null)
    await page.mouse.click(box.x + 60, box.y + 10)
    assert.equal(await open(), null)
  })
  await step('a click opens that piece alone, where it stands, with the caret where it landed', async () => {
    const [here, below] = [await top(after), await top(cell)]
    const at = await after.evaluate(node => { const range = document.createRange(); range.setStart(node.firstChild, 'measures '.length + 1); range.setEnd(node.firstChild, 'measures '.length + 2); const box = range.getBoundingClientRect(); return { x: box.left, y: box.top + 8 } })
    await page.mouse.click(at.x, at.y)
    await page.waitForFunction(() => window.tldaNotebook.active)
    const state = await open()
    assert.equal(state.text, 'measures spread around it.')
    assert.ok(Math.abs(state.caret - 'measures '.length) <= 2, String(state.caret))
    assert.ok(Math.abs(await top(page.locator('.nb-editing')) - here) < 1.5)
    // The open piece brings one spare line of its own, and no more than that.
    const moved = await top(cell) - below
    assert.ok(moved >= 0 && moved < 40, String(moved))
    assert.equal(await page.locator('.math.display .katex').count(), 1)
  })
  await step('an edit is drawn again and touches only its own line; undo brings Quarto\'s own back', async () => {
    await page.keyboard.press('End'); await page.keyboard.type(' So does $s$.'); await page.keyboard.press('Escape')
    assert.equal(await text(), source.replace('measures spread around it.', 'measures spread around it. So does $s$.'))
    assert.equal(await page.locator('main p', { hasText: 'So does' }).locator('.katex').count(), 1)
    await page.keyboard.press('Control+z')
    assert.equal(await text(), source)
  })
  await step('typing math moves nothing and covers nothing: it is typeset in the spare line', async () => {
    await after.click(); await page.waitForFunction(() => window.tldaNotebook.active)
    const places = () => page.evaluate(() => ['.nb-editing', '.cm-editor', '.nb-foot', '.nb-cell'].map(name => { const box = document.querySelector(name).getBoundingClientRect(); return [box.top, box.bottom] }))
    const before = await places()
    await page.keyboard.press('End'); await page.keyboard.type(' $s^2$'); await page.keyboard.press('ArrowLeft')
    assert.equal(await page.locator('.nb-tex-preview:not(.nb-blank) .katex').count(), 1)
    assert.deepEqual(await places(), before)
    const [editor, preview] = await page.evaluate(() => ['.cm-editor', '.nb-tex-preview'].map(name => document.querySelector(name).getBoundingClientRect().toJSON()))
    assert.ok(preview.top >= editor.bottom - 1)
    await page.keyboard.press('Escape'); await page.keyboard.press('Control+z')
    assert.equal(await text(), source)
  })
  await step('an equation wider than the page fades where there is more, and slides', async () => {
    const equation = page.locator('.math.display .katex-display')
    const more = () => equation.evaluate(node => [node.classList.contains('nb-wide'), node.style.getPropertyValue('--nb-more-left'), node.style.getPropertyValue('--nb-more-right')])
    assert.equal((await more())[0], false)
    await page.setViewportSize({ width: 230, height: 700 }); await page.waitForTimeout(200)
    assert.deepEqual((await more()).slice(0, 2), [true, '0px'])
    assert.ok(parseInt((await more())[2]) > 0)
    await equation.evaluate(node => { node.scrollLeft = 1000 }); await page.waitForTimeout(100)
    assert.equal((await more())[2], '0px')
    await page.setViewportSize({ width: 1200, height: 900 }); await page.waitForTimeout(200)
    assert.equal((await more())[0], false)
  })
  await step('a locked piece does not open', async () => { await locked.click(); assert.equal(await open(), null) })
  await step('a code note lights its line', async () => {
    await page.locator('.nb-notes .nb-note').nth(1).click()
    assert.deepEqual(await cell.locator('.nb-noted').evaluateAll(rows => rows.map(row => row.dataset.codeNote)), ['2'])
  })
  await step('controls show only on the chunk pointed at', async () => {
    await page.mouse.move(2, 2)
    assert.equal(await cell.locator('.nb-cell-bar').evaluate(node => getComputedStyle(node).opacity), '0')
    await cell.hover()
    assert.equal(await cell.locator('.nb-cell-bar').evaluate(node => getComputedStyle(node).opacity), '1')
  })
  await step('split, merge, delete and undo keep the code and its output', async () => {
    const output = await cell.locator('.nb-output').innerText()
    assert.match(output, /value/)
    await cell.locator('.nb-line').nth(1).click(); await page.keyboard.press('Home')
    await cell.getByLabel('Split at the cursor').click()
    assert.equal(await cell.count(), 2)
    await page.keyboard.press('Escape'); await cell.nth(1).hover(); await cell.nth(1).getByLabel('Merge with the chunk above').click(); await page.keyboard.press('Escape')
    assert.equal(await text(), source)
    await cell.hover(); await cell.getByLabel('Delete chunk').click()
    assert.equal(await cell.count(), 0)
    assert.equal(await page.locator('.nb-notice, .nb-undo-here').count(), 0)
    await page.locator('.nb-undo').click()
    assert.equal(await text(), source)
    assert.equal(await cell.locator('.nb-output').innerText(), output)
  })
  await step('with the bar off the screen, Undo is where the deleted chunk was', async () => {
    await page.setViewportSize({ width: 1200, height: 260 })
    await cell.evaluate(node => node.scrollIntoView({ block: 'center' })); await cell.hover()
    assert.ok(await page.locator('.nb-bar').evaluate(node => node.getBoundingClientRect().bottom) < 0)
    await cell.getByLabel('Delete chunk').click()
    const here = page.locator('.nb-undo-here')
    assert.equal((await here.innerText()).trim(), '')
    await here.getByLabel('Undo').click()
    assert.equal(await text(), source)
    assert.equal(await here.count(), 0)
    await page.setViewportSize({ width: 1200, height: 900 })
  })
  await step('the scissors wait for a cursor in the chunk', async () => {
    await cell.hover()
    assert.equal(await cell.getByLabel('Split at the cursor').isDisabled(), true)
    await cell.locator('.nb-code').click()
    assert.equal(await cell.getByLabel('Split at the cursor').isDisabled(), false)
    await page.keyboard.press('Escape')
  })
  await step('a picture goes in at the caret and its corner sets its width', async () => {
    await page.locator('main li', { hasText: 'Download' }).click(); await page.keyboard.press('Control+End')
    await page.getByLabel('Insert', { exact: true }).click()
    await page.locator('.nb-insert input[type=file]').last().setInputFiles({ name: 'p.png', mimeType: 'image/png', buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 400, height: 120 } }) })
    await page.locator('.nb-tile').hover(); await page.getByLabel('Insert Photo 1').click()
    assert.ok(await page.locator('.nb-tex-preview:not(.nb-blank) img').evaluate(image => image.naturalWidth) > 0, 'the photo shows while its line is still source')
    await page.keyboard.press('Escape')
    const grip = page.locator('.nb-grip'); await page.locator('.nb-image').hover()
    const box = await grip.boundingBox()
    await page.mouse.move(box.x + 8, box.y + 8); await page.mouse.down(); await page.mouse.move(box.x - 150, box.y, { steps: 5 }); await page.mouse.up()
    assert.match(await text(), /!\[Photo 1\]\(photos\/[\w-]+\.png\)\{width=\d+%\}/)
  })
  await step('a photo opens at full size, zooms, and changes nothing', async () => {
    const saved = await text()
    await page.locator('.nb-image img').click()
    const image = page.locator('.nb-photo-view img')
    const before = (await image.boundingBox()).width
    await image.dblclick()
    assert.ok((await image.boundingBox()).width > 2 * before)
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('.nb-photo-view').count(), 0)
    assert.equal(await open(), null)
    assert.equal(await text(), saved)
  })
  await step('work is still there after a reload', async () => {
    const saved = await text(); await page.waitForTimeout(500); await load()
    assert.equal(await text(), saved)
    assert.ok(await page.locator('.nb-image img').evaluate(image => image.naturalWidth) > 0)
  })
  if (process.argv.includes('--with-r')) await step('R runs, and its output is there next time without running', async () => {
    await cell.hover(); await cell.getByLabel('Run', { exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.nb-result-table'), null, { timeout: 45000 })
    await page.waitForTimeout(400); await load(); await page.waitForTimeout(400)
    assert.equal(await cell.locator('.nb-result-table').count(), 1)
    assert.equal(await page.evaluate(() => window.tldaNotebook.engine.stats().sessionInitCount), 0)
  })
  if (process.argv.includes('--with-r')) await step('a single result is kept over a reload, and an error never replaces what the page came with', async () => {
    const run = async code => {
      await cell.locator('.nb-code').click(); await page.waitForFunction(() => window.tldaNotebook.active)
      await page.keyboard.press('Control+a'); await page.keyboard.type(code); await page.keyboard.press('Control+Enter'); await page.waitForTimeout(300)
      await page.waitForFunction(() => !document.querySelector('[data-running], [data-queued]'), null, { timeout: 45000 })
      await page.keyboard.press('Escape'); await page.waitForTimeout(500); await load(); await page.waitForTimeout(400)
      return (await cell.locator('.nb-output').innerText()).trim()
    }
    assert.equal(await run('6 * 7'), '[1] 42')
    assert.doesNotMatch(await run('stop("no")'), /Error/)
  })
  if (process.argv.includes('--with-r')) await step('long output scrolls in one window, with a way to its end and back', async () => {
    await cell.locator('.nb-code').click(); await page.waitForFunction(() => window.tldaNotebook.active); await page.keyboard.press('Control+a'); await page.keyboard.type('1:4000'); await page.keyboard.press('Control+Enter')
    await page.waitForFunction(() => /\[3\d\d\d\]/.test(document.querySelector('.nb-cell .nb-output').textContent), null, { timeout: 45000 })
    assert.equal(await cell.locator('.nb-scroll').count(), 1)
    const end = cell.locator('.nb-scroll-end')
    assert.equal((await end.innerText()).trim(), 'Scroll to bottom')
    await end.click(); await page.waitForTimeout(150)
    assert.equal((await end.innerText()).trim(), 'Scroll to top')
  })
  assert.deepEqual(faults, [])
} finally {
  await browser?.close()
  server?.close()
  rmSync(work, { recursive: true, force: true })
}
