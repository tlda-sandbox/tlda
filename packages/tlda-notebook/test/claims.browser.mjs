#!/usr/bin/env node
// A paper's claims have IDs, `[words]{#clm-peak}`, for what is beside them to
// hang on, and its figures and equations have numbers. Changes each one's
// paragraph, and words in tabs and under figures, in a real browser, on a page
// rendered by plain `quarto render`. Needs Quarto and Playwright.
//   node packages/tlda-notebook/test/claims.browser.mjs [chapter.qmd]
// With a chapter of your own, its claims are tried and not the ones below.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve } from 'node:path'
import { buildNotebook } from '../build.mjs'

const playwright = createRequire(import.meta.url)('playwright')
const extension = resolve(import.meta.dirname, '../../../extensions/tlda-notebook')
const work = mkdtempSync(join(tmpdir(), 'tlda-claims-'))
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }
const claims = String.raw`---
title: Claims
format: tlda-notebook-html
---

Before it. [This is largest at $t=[0,1]$, *always* [(Why)](#why)]{#clm-peak}. We go on.

Here. [If $x>0$, then [(Why)](#why)
$$
\mathbb{P}(x)
=1
$$]{#clm-sure}
And so on.

[If there is an $r$ with
$$
x \le r
$$
then $y\le r$]{#clm-radius}, and [it is small]{#clm-small .small}. Done.

- [One in a list [(Why)](#why)]{#clm-list}.

# Why {#why}

Because.
`
const parts = String.raw`---
title: Parts
format: tlda-notebook-html
---

See @fig-one, @fig-left, @eq-sum and @eq-in.

::: {.panel-tabset}

## First

Words in the first tab.

More in the first.

## Second

Words in the second tab.

:::

::: {#fig-pair layout-ncol=2}

![The left one](a.svg){#fig-left}

![The right one](b.svg){#fig-right}

Both of them
:::

::: {layout-ncol=2}

![Plain left](a.svg)

![Plain right](b.svg)

:::

![A figure by itself](a.svg){#fig-one width=50%}

$$
x = 1
$$ {#eq-sum}

| Light | Tomatoes |
|---|---|
| Sun | 3 |

: What we counted {#tbl-beds}

::: {#tbl-box}

| Name | Votes |
|---|---|
| Ada | 7 |

Who got what
:::

Before it
$$
z = 3
$$ {#eq-in}
and after it.
`
let browser, server

try {
  await buildNotebook()
  cpSync(join(extension, '_extensions'), join(work, '_extensions'), { recursive: true })
  // Nothing is run: the claims are in the text.
  const source = process.argv[2] ? readFileSync(process.argv[2], 'utf8') : claims
  writeFileSync(join(work, 'claims.qmd'), source)
  execFileSync('quarto', ['render', 'claims.qmd', '--no-execute'], { cwd: work, stdio: 'pipe' })
  if (!process.argv[2]) {
    for (const name of ['a.svg', 'b.svg']) writeFileSync(join(work, name), '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#888"/></svg>')
    writeFileSync(join(work, 'parts.qmd'), parts)
    execFileSync('quarto', ['render', 'parts.qmd'], { cwd: work, stdio: 'pipe' })
  }
  server = createServer((request, response) => {
    try {
      const file = join(work, normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname)))
      const bytes = readFileSync(file)
      response.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' }).end(bytes)
    } catch { response.writeHead(404).end() }
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  browser = await playwright[process.env.BROWSER || 'chromium'].launch(process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1' } } : {})
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
  page.setDefaultTimeout(5000)
  await page.goto(`http://127.0.0.1:${server.address().port}/claims.html`)
  await page.waitForFunction(() => document.documentElement.dataset.tldaNotebook === 'ready')
  await page.waitForTimeout(600)
  assert.equal(await page.evaluate(() => window.tldaNotebook.currentText()), source)
  const ids = await page.evaluate(() => [...document.querySelectorAll('[id^="clm-"]')].map(node => node.id))
  assert.ok(ids.length >= 5, String(ids))
  // KaTeX or not, a formula counts as one sign, and so do any spaces.
  const claim = id => page.evaluate(id => {
    const nodes = document.querySelectorAll(`[id="${id}"]`), copy = nodes[0]?.cloneNode(true)
    copy?.querySelectorAll('.math').forEach(math => math.replaceWith(' ∎ '))
    return copy && { count: nodes.length, words: copy.textContent.replace(/\s+/g, ' ').trim(), links: [...copy.querySelectorAll('a')].map(link => link.getAttribute('href')) }
  }, id)
  const before = Object.fromEntries(await Promise.all(ids.map(async id => [id, await claim(id)])))
  for (const id of ids) {
    await page.evaluate(id => document.getElementById(id).closest('.nb-piece').scrollIntoView({ block: 'center' }), id)
    // Left of a formula or a link there is always a letter to click.
    const at = await page.evaluate(id => {
      const piece = document.getElementById(id).closest('.nb-piece'), walker = document.createTreeWalker(piece, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const node = walker.currentNode
        if (!/\w{2}/.test(node.data) || node.parentElement.closest('a, .math')) continue
        const range = document.createRange()
        range.setStart(node, node.data.search(/\w/)); range.setEnd(node, node.data.search(/\w/) + 1)
        const box = range.getBoundingClientRect()
        return { x: box.x + 2, y: box.y + box.height / 2 }
      }
    }, id)
    await page.mouse.click(at.x, at.y)
    await page.waitForFunction(() => window.tldaNotebook.active).catch(error => { throw new Error(`${id} did not open`, { cause: error }) })
    assert.ok((await page.evaluate(() => window.tldaNotebook.active.editor.text)).includes(`{#${id}`), `${id}: another piece opened`)
    await page.keyboard.press('Control+End'); await page.keyboard.type(' So there.'); await page.keyboard.press('Escape')
    await page.waitForFunction(() => !window.tldaNotebook.active)
    assert.deepEqual(await claim(id), before[id], id)
  }
  assert.equal((await page.evaluate(() => window.tldaNotebook.currentText())).split(' So there.').length - 1 > 0, true)
  assert.doesNotMatch(await page.evaluate(() => { const copy = document.querySelector('main').cloneNode(true); copy.querySelectorAll('.math, .nb-cell, .quarto-embedded-source-code, script').forEach(node => node.remove()); return copy.textContent }), /\{#|\]\{|\$\$/)
  assert.equal(await page.locator('.nb-tex-error').count(), 0)
  console.log(`ok  ${ids.length} claims keep their ID, link and math when their paragraph is changed, and show no brackets`)

  if (!process.argv[2]) {
    await page.goto(`http://127.0.0.1:${server.address().port}/parts.html`)
    await page.waitForFunction(() => document.documentElement.dataset.tldaNotebook === 'ready')
    await page.waitForTimeout(600)
    const change = async (place, from, to) => {
      await place.click({ position: { x: 6, y: 10 } })
      await page.waitForFunction(() => window.tldaNotebook.active)
      const text = await page.evaluate(() => window.tldaNotebook.active.editor.text)
      assert.ok(text.includes(from), `${from}: what opened was ${text}`)
      await page.keyboard.press('Control+a'); await page.keyboard.insertText(text.replace(from, to)); await page.keyboard.press('Escape')
      await page.waitForFunction(() => !window.tldaNotebook.active)
    }
    const said = (...places) => page.evaluate(places => places.map(place => [...document.querySelectorAll(place)].map(node => node.textContent.replace(/\s+/g, ' ').trim())), places)
    await change(page.locator('main p', { hasText: 'See' }), 'See', 'Look at')
    assert.deepEqual(await said('main p a.quarto-xref'), [['Figure 2', 'Figure 1 (a)', 'Equation 1', 'Equation 2']])
    await change(page.locator('.tab-pane p').first(), 'Words', 'New words')
    assert.deepEqual(await said('.tab-pane:nth-child(1) > p', '.tab-pane:nth-child(2) > p'), [['New words in the first tab.', 'More in the first.'], ['Words in the second tab.']])
    await change(page.locator('figcaption', { hasText: 'Plain left' }), 'left', 'port')
    await change(page.locator('#fig-left figcaption'), 'left', 'port')
    await change(page.locator('#fig-pair figcaption', { hasText: 'Both' }), 'Both', 'The two')
    await change(page.locator('#fig-one figcaption'), 'by itself', 'alone')
    assert.deepEqual(await said('.quarto-layout-cell', '#fig-left figcaption', '#fig-pair > figure > figcaption', '#fig-one figcaption'),
      [['(a) The port one', '(b) The right one', 'Plain port', 'Plain right'], ['(a) The port one'], ['Figure 1: The two of them'], ['Figure 2: A figure alone']])
    assert.equal(await page.locator('main img').count(), 5)
    await change(page.locator('[id="tbl-beds"] td').first(), 'Sun | 3', 'Sun | 4')
    await change(page.locator('[id="tbl-beds"] td').first(), 'What we', 'All we')
    assert.deepEqual(await said('[id="tbl-beds"] td', '[id="tbl-beds"] caption, [id="tbl-beds"] figcaption', '[id="tbl-beds"] table'), [['Sun', '4'], ['Table 1: All we counted'], ['Light Tomatoes Sun 4']])
    await change(page.locator('[id="tbl-box"] th').first(), 'Name', 'Who')
    assert.deepEqual(await said('[id="tbl-box"] figcaption', '[id="tbl-box"] table'), [['Table 2: Who got what'], ['Who Votes Ada 7']])
    await change(page.locator('[id="tbl-box"] figcaption'), 'got', 'won')
    assert.deepEqual(await said('[id="tbl-box"] figcaption', '[id="tbl-box"] table'), [['Table 2: Who won what'], ['Who Votes Ada 7']])
    await change(page.locator('[id="eq-sum"]'), 'x = 1', 'y = 2')
    await change(page.locator('[id="eq-in"]'), 'z = 3', 'z = 4')
    await change(page.locator('main p', { hasText: 'and after it' }), 'after', 'behind')
    assert.deepEqual(await page.evaluate(() => ['eq-sum', 'eq-in'].map(id => [...document.querySelectorAll(`[id="${id}"] annotation`)].map(node => node.textContent.replace(/\s+/g, ' ')))), [['y = 2 \\tag{1}'], ['z = 4 \\tag{2}']])
    console.log('ok  words in tabs and under figures are changed where they stand, and figures and equations keep their number and ID')
  }
} finally {
  await browser?.close()
  server?.close()
  rmSync(work, { recursive: true, force: true })
}
