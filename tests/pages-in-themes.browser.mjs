// Quarto and Markdown pages in tlda's themes: on the canvas a page paints nothing
// behind itself, and nothing in it is opaque and wider than a block of code.
// In the real app, with made-up pages. Needs Quarto. TLDA_TEST_BROWSER=webkit
// does it in Safari's engine, and KEEP=<folder> leaves pictures of it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as playwright from 'playwright'
import { makeProject, startServer } from './helpers/app-with-projects.mjs'

const common = `## Words

Half shade did [best](#the-end), with $\\mu = 5$ and \`n\` beds.

\`\`\`r
beds <- read.csv("beds.csv") # a comment
mean(beds$tomatoes)
\`\`\`

| Light | Tomatoes |
|---|---|
| Sun | 3 |
| Shade | 2 |

> A quote.
`
const end = `
## The end

Nothing more.
`
const pages = {
  quarto: ['page.qmd', 'qmd', `---\ntitle: "Beds of tomatoes"\nformat: html\n---\n\n${common}
::: {.callout-note}
## A box
Inside.
:::

::: {.callout-tip collapse="true"}
## A closed box
Inside.
:::

::: {.panel-tabset}

## One

First.

## Two

Second.

:::

![A figure](a.svg){#fig-a}
${end}`],
  markdown: ['page.md', 'markdown', `# Beds of tomatoes\n\n${common}\n![A figure](a.svg)\n${end}`],
}
const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120"><circle cx="60" cy="60" r="50" fill="#369"/></svg>'
const quarto = (() => { try { execFileSync('quarto', ['--version'], { stdio: 'pipe' }); return true } catch { return false } })()

test('Quarto and Markdown pages let the canvas through in Fog and in Power Company, light and dark', { timeout: 200_000, skip: !quarto && 'Quarto isn’t here' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pages-in-themes-')), cleanups = []
  t.after(async () => { for (const clean of cleanups.reverse()) await clean(); rmSync(dir, { recursive: true, force: true }) })
  const app = await startServer(dir, cleanups)
  await Promise.all(Object.entries(pages).map(([name, [root, format, text]]) => makeProject(app, name, new Map([[root, text], ['a.svg', picture]]), { root, format })))
  const engine = process.env.TLDA_TEST_BROWSER || 'chromium', proxy = process.env.HTTPS_PROXY && { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1' }
  const browser = await playwright[engine].launch(proxy ? { proxy } : {})
  cleanups.push(() => browser.close())
  await Promise.all(Object.keys(pages).map(async name => {
    for (const [family, scheme] of [['fog', 'light'], ['fog', 'dark'], ['power', 'light'], ['power', 'dark']]) {
      const where = `${name}, ${family} ${scheme}`, context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, ignoreHTTPSErrors: true }), page = await context.newPage()
      await page.addInitScript(([family, scheme]) => { if (window === top) { localStorage.setItem('tlda-theme-family', family); localStorage.setItem('tlda-color-scheme', scheme) } }, [family, scheme])
      await page.goto(`${app.base}/?project=${name}&name=tester`, { waitUntil: 'domcontentloaded' })
      const on = '[data-shape-type="html-page"] iframe', frame = page.frameLocator(on).first()
      await frame.getByText('Nothing more.').waitFor({ timeout: 60_000 })
      await page.waitForTimeout(1200)
      const found = await frame.locator('html').evaluate(root => {
        const alpha = color => /^rgb\(/.test(color) ? 1 : color.startsWith('rgba') ? Number(color.slice(0, -1).split(',')[3]) : color === 'transparent' ? 0 : 1
        const block = Math.max(...[...root.querySelectorAll('pre, div.sourceCode')].map(node => node.getBoundingClientRect().width))
        const painted = [...root.querySelectorAll('*'), root].filter(node => alpha(getComputedStyle(node).backgroundColor) > .05)
        return {
          block,
          wide: painted.filter(node => node === root || node === document.body || node.getBoundingClientRect().width > block + 1).map(node => `${node.tagName}.${node.className} ${getComputedStyle(node).backgroundColor}`),
          marks: [...root.querySelectorAll('.tlda-preview-eye')].filter(eye => !eye.nextElementSibling?.textContent.trim()).length,
          eyes: root.querySelectorAll('.tlda-preview-eye').length,
        }
      })
      assert.ok(found.block > 300, `${where}: no block of code to compare with`)
      assert.deepEqual(found.wide, [], where)
      assert.equal(found.marks, 0, `${where}: marks before links that say nothing`)
      assert.ok(found.eyes > 0, `${where}: the link that does say something has its eye`)
      // What is really painted: left of the text, in the page and beside it, it is the same color.
      const box = await page.locator(on).first().boundingBox(), clip = x => ({ x: Math.round(x), y: 540, width: 4, height: 4 })
      if (process.env.KEEP) await page.screenshot({ path: join(process.env.KEEP, `${engine}-${name}-${family}-${scheme}.png`) })
      const [inside, beside] = await Promise.all([box.x + box.width - 8, box.x + box.width + 24].map(x => page.screenshot({ clip: clip(x) })))
      assert.ok(inside.equals(beside), `${where}: the page has another color than the canvas beside it`)
      await context.close()
    }
  }))
})
