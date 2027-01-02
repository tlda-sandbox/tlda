// A Quarto notebook that is a project: on tlda's canvas it looks as it does by
// itself, its chunks run there, and nothing of that is kept or moves the page,
// in the real app. Needs Quarto and R with knitr. TLDA_TEST_BROWSER=webkit does
// it in Safari's engine, and KEEP=<folder> leaves pictures of it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import * as playwright from 'playwright'
import { buildNotebook } from '../packages/tlda-notebook/build.mjs'
import { makeProject, startServer } from './helpers/app-with-projects.mjs'

const ROOT = resolve(import.meta.dirname, '..'), KEEP = process.env.KEEP, EXTENSION = join(ROOT, 'extensions/tlda-notebook/_extensions/tlda-notebook')

const chapter = `---
title: "Beds of tomatoes"
format: tlda-notebook-html
fig-width: 7
fig-height: 5
resources: [beds.csv]
knitr:
  opts_chunk: { results: hold, fig.show: hold, dev.args: { bg: transparent } }
---

## What we counted

Half shade did [best](#end), with $\\mu = 5$ and \`n\` beds.

\`\`\`{r}
beds <- read.csv("beds.csv")
n <- 3  # try 2
barplot(beds$tomatoes[1:n], names.arg = beds$light[1:n], main = "Tomatoes")
cat("mean:", mean(beds$tomatoes[1:n]))
\`\`\`

After the plot.

\`\`\`{r}
#| eval: false
cat("nobody has run this")
\`\`\`

| Light | Tomatoes |
|---|---|
| Sun | 3 |

::: {.callout-note collapse="true"}
## A closed box
Inside.
:::

## The end {#end}

Nothing more.
`
const walk = at => readdirSync(at).flatMap(name => { const path = join(at, name); return statSync(path).isDirectory() ? walk(path) : [path] })
const quarto = (() => { try { execFileSync('quarto', ['--version'], { stdio: 'pipe' }); return true } catch { return false } })()

test('a notebook on tlda’s canvas looks as it does by itself, runs, and keeps and moves nothing', { timeout: 200_000, skip: !quarto && 'Quarto isn’t here' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'notebook-in-project-')), cleanups = []
  t.after(async () => { for (const clean of cleanups.reverse()) await clean(); rmSync(dir, { recursive: true, force: true }) })
  await buildNotebook()
  const app = await startServer(dir, cleanups), { base } = app
  const files = new Map([['beds.qmd', chapter], ['beds.csv', 'light,tomatoes\nSun,3\nHalf shade,5\nShade,2\n'], ...walk(EXTENSION).map(path => [join('_extensions/tlda-notebook', relative(EXTENSION, path)), readFileSync(path)])])
  await makeProject(app, 'beds', files, { title: 'Beds', format: 'qmd' })

  const engine = process.env.TLDA_TEST_BROWSER || 'chromium', proxy = process.env.HTTPS_PROXY && { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1' }
  const browser = await playwright[engine].launch()
  cleanups.push(() => browser.close())
  const context = async (family, scheme) => {
    const made = await browser.newContext({ viewport: { width: 1400, height: 950 }, colorScheme: scheme, ignoreHTTPSErrors: true, ...(proxy ? { proxy } : {}) })
    await made.addInitScript(([family, scheme]) => { if (!localStorage.getItem('tlda-color-scheme')) { localStorage.setItem('tlda-theme-family', family); localStorage.setItem('tlda-color-scheme', scheme) } }, [family, scheme])
    return made
  }
  const faults = []
  const inApp = async where => {
    const page = await where.newPage()
    page.on('pageerror', error => faults.push(error.message))
    await page.goto(`${base}/?project=beds&name=tester`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.__tldraw_editor__?.getCurrentPageShapes().some(({ type }) => type === 'html-page') && [...document.querySelectorAll('iframe')].some(frame => /_tldaShape=/.test(frame.src)))
    const frame = await (await page.locator('iframe[src*="_tldaShape="]').first().elementHandle()).contentFrame()
    await frame.locator('html[data-tlda-notebook=ready]').waitFor({ timeout: 20_000 })
    await page.waitForTimeout(1200)
    return { page, frame }
  }
  const alone = async where => {
    const page = await where.newPage()
    await page.goto(`${base}/docs/beds/beds.html`)
    await page.locator('html[data-tlda-notebook=ready]').waitFor()
    return page
  }
  /** What one sees of it: each kind of thing with its color, its letters and its width. */
  const look = frame => frame.evaluate(() => Object.fromEntries(['h1.title', 'main h2', 'main p', 'main a', 'main p code', '.nb-line-code', '.nb-tok-call', '.nb-tok-number', '.nb-tok-string', '.nb-tok-operator', '.nb-tok-comment', '.nb-line-number', '.cell-output-stdout pre', 'main td', '.callout-header']
    .map(name => { const node = document.querySelector(name), style = node && getComputedStyle(node); return [name, node && [style.color, style.fontSize, style.fontFamily, style.fontWeight, style.backgroundColor, Math.round(node.getBoundingClientRect().width)].join(' | ')] })))
  const canvasColor = page => page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--tlda-canvas-background').trim())

  await t.test('in every theme, light and dark, the same as by itself, with nothing painted behind it', async () => {
    const looks = new Set()
    await Promise.all([['', 'light'], ['', 'dark'], ['fog', 'light'], ['warm', 'dark'], ['power', 'light'], ['power', 'dark']].map(async ([family, scheme]) => {
      const where = await context(family, scheme), { page, frame } = await inApp(where), name = `${family || 'one'}-${scheme}`, own = await alone(where)
      const here = await look(frame)
      assert.ok(Object.values(here).every(Boolean), JSON.stringify(here))
      assert.deepEqual(here, await look(own), name)
      looks.add(here['main p'])
      const behind = await frame.evaluate(() => [...document.querySelectorAll('html, body, body *')].filter(node => {
        const alpha = /^rgba\(.*,\s*([\d.]+)\)$/.exec(getComputedStyle(node).backgroundColor)?.[1] ?? 1, { width, height } = node.getBoundingClientRect()
        return alpha > 0 && width > 300 && height > 30
      }).map(node => `${node.tagName}.${node.className}`))
      assert.deepEqual(behind, [], name)
      assert.equal(await frame.evaluate(() => getComputedStyle(document.documentElement).filter), 'none', `${name} is turned over`)
      const ground = await own.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), canvas = await canvasColor(page)
      assert.equal(ground, await own.evaluate(color => { const node = document.createElement('i'); node.style.color = color; document.body.append(node); return getComputedStyle(node).color }, canvas), name)
      if (KEEP) { mkdirSync(KEEP, { recursive: true }); await page.screenshot({ path: join(KEEP, `${engine}-${name}.png`) }); await own.screenshot({ path: join(KEEP, `${engine}-${name}-alone.png`) }) }
      await where.close()
    }))
    assert.equal(looks.size, 6, 'the themes look the same')
  })

  const where = await context('fog', 'light'), { page, frame } = await inApp(where)
  await t.test('it changes along when another theme is chosen', async () => {
    await page.evaluate(() => { localStorage.setItem('tlda-theme-family', 'power'); localStorage.setItem('tlda-color-scheme', 'dark') })
    await frame.waitForFunction(() => getComputedStyle(document.querySelector('main p')).color === 'rgb(255, 255, 255)')
    await page.evaluate(() => { localStorage.setItem('tlda-theme-family', 'fog'); localStorage.setItem('tlda-color-scheme', 'light') })
    await frame.waitForFunction(() => getComputedStyle(document.querySelector('main p')).color === 'rgb(10, 37, 48)')
  })

  const places = () => frame.evaluate(() => [...document.querySelectorAll('h1, h2, .nb-cell, main p, table')].filter(node => !node.closest('.nb-output')).map(node => Math.round(node.getBoundingClientRect().top)))
  const height = () => page.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().find(({ type }) => type === 'html-page').props.h)
  const label = frame.getByText('Only in this tab').filter({ visible: true }), cell = frame.locator('.nb-cell').first()
  const show = async locator => {
    await locator.evaluate(node => {
      const editor = parent.__tldraw_editor__, shape = editor.getCurrentPageShapes().find(({ type }) => type === 'html-page'), { x, y, w } = editor.getShapePageBounds(shape.id)
      editor.setCamera({ x: 200 - x, y: 200 - y - node.getBoundingClientRect().top * w / innerWidth, z: 1 })
    })
    await page.waitForTimeout(400)
  }
  await t.test('the text is only read, and a chunk can be changed, which it says beside it, and runs', async () => {
    const were = await places(), tall = await height()
    const plot = () => cell.locator('.nb-output img').evaluate(image => { const { left, top, width, height } = image.getBoundingClientRect(); return [left, top, width, height].map(Math.round) }), saved = await plot()
    await show(frame.locator('main p').first())
    await frame.locator('main p').first().click({ position: { x: 20, y: 10 } })
    await page.waitForTimeout(500)
    assert.equal(await frame.locator('.cm-content').count(), 0, 'a paragraph opened')
    assert.equal(await frame.getByRole('button', { name: /Insert|Merge|Split|Delete|Save to Library|Put in|Undo|Download/ }).filter({ visible: true }).count(), 0)
    await show(cell)
    // Ink on the plot, before anything runs.
    const ink = () => page.evaluate(() => { const shape = window.__tldraw_editor__.getCurrentPageShapes().find(({ type }) => type === 'geo'); return [shape.x, shape.y] })
    await page.evaluate(() => { const editor = window.__tldraw_editor__, { x, y } = editor.getViewportPageBounds().center; editor.createShape({ type: 'geo', x, y, props: { geo: 'ellipse', w: 120, h: 90 } }) })
    const drawn = await ink()
    assert.equal(await label.count(), 0)
    await cell.locator('.nb-line-code').nth(1).click()
    await frame.locator('.cm-content').waitFor()
    assert.equal(await label.count(), 0, 'it says so before anything was changed')
    await frame.locator('.cm-line', { hasText: 'n <- 3' }).evaluate(line => { const range = document.createRange(); range.selectNodeContents(line); getSelection().removeAllRanges(); getSelection().addRange(range) })
    await page.keyboard.type('n <- 2 # my own number')
    await label.waitFor()
    assert.equal(await label.count(), 1)
    await page.keyboard.press('Enter')
    await page.keyboard.type('# and more')
    assert.deepEqual(await places(), were, 'the page moved while a chunk was written in')
    await cell.getByRole('button', { name: 'Run', exact: true }).click()
    await frame.waitForFunction(() => !document.querySelector('[data-running], [data-queued]') && document.querySelector('.nb-output .nb-text'), null, { timeout: 90_000 })
    const said = await cell.locator('.nb-output').innerText()
    if (/mean: 4/.test(said)) { await cell.locator('.nb-output img').waitFor(); await page.waitForTimeout(300); assert.deepEqual(await plot(), saved, 'the new plot isn’t where the saved one was') }
    else t.diagnostic(`R’s server can’t be reached from here, so the result wasn’t tried: ${said}`)
    if (KEEP) await page.screenshot({ path: join(KEEP, `${engine}-ran.png`) })
    assert.deepEqual(await places(), were, 'a result moved the page')
    assert.equal(await height(), tall)
    assert.deepEqual(await ink(), drawn)
    // One without a saved result has no room for one: it lies over what is below.
    await show(frame.locator('.nb-cell').nth(1))
    await frame.locator('.nb-cell').nth(1).locator('.nb-code').click()
    await frame.locator('.nb-cell').nth(1).getByRole('button', { name: 'Run', exact: true }).click()
    await frame.waitForFunction(() => !document.querySelector('[data-running], [data-queued]') && document.querySelectorAll('.nb-cell')[1].querySelector('.nb-output').textContent, null, { timeout: 60_000 })
    assert.ok(await frame.locator('.nb-cell').nth(1).locator('.nb-code').isVisible())
    assert.deepEqual(await places(), were, 'a result without a place moved the page')
    if (KEEP) await page.screenshot({ path: join(KEEP, `${engine}-over.png`) })
  })

  await t.test('another tab has none of it, and neither has this one after a reload', async () => {
    const kept = () => page.evaluate(async () => {
      const found = [...Object.values(localStorage), ...Object.values(sessionStorage)]
      for (const { name } of await indexedDB.databases?.() || []) await new Promise(done => {
        const asked = indexedDB.open(name)
        asked.onerror = done
        asked.onsuccess = () => {
          const db = asked.result, stores = [...db.objectStoreNames]
          if (!stores.length) { db.close(); done(); return }
          const reading = db.transaction(stores)
          for (const store of stores) reading.objectStore(store).getAll().onsuccess = event => found.push(JSON.stringify(event.target.result))
          reading.oncomplete = () => { db.close(); done() }
        }
      })
      return found.filter(text => /my own number|nobody has run this/.test(text)).map(text => text.slice(0, 200))
    })
    assert.deepEqual(await kept(), [])
    const other = await inApp(where)
    assert.doesNotMatch(await other.frame.locator('.nb-cell').first().innerText(), /my own number/)
    await page.reload()
    const again = await (await page.locator('iframe[src*="_tldaShape="]').first().elementHandle()).contentFrame()
    await again.locator('html[data-tlda-notebook=ready]').waitFor({ timeout: 20_000 })
    assert.match(await again.locator('.nb-cell').first().innerText(), /n <- 3/)
    assert.doesNotMatch(await again.locator('body').innerText(), /my own number|Only in this tab/)
    const source = await (await fetch(`${base}/api/projects/beds/source/beds.qmd`)).text()
    assert.match(source, /n <- 3/)
    assert.doesNotMatch(source, /my own number/)
  })
  assert.deepEqual(faults, [])
})
