#!/usr/bin/env node
// Nothing in the Paper ⇄ Lean column folds, in a real browser: in every
// section frame, no fold is closed and no fold control shows. A section built
// before folds were removed (it still carries <details>) is shown open, with
// no toggle, from the moment it loads; a section built since has no fold at all.
//
// node tests/paper-lean-unfolded-browser.mjs <origin> <project>
//
// Fixture-based when the project is tests/fixtures/paper-lean-column's. To see
// the already-served case, point it at a project whose column was built before
// this change (its sections hold <details>); the check reports how many folds
// it found.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { chromium } = createRequire(import.meta.url)('playwright')
const [origin, project] = process.argv.slice(2)
if (!origin || !project) {
  console.error('usage: node tests/paper-lean-unfolded-browser.mjs <origin> <project>')
  process.exit(2)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const browser = await chromium.launch()
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })).newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
await page.goto(`${origin}/?project=${encodeURIComponent(project)}&name=unfolded-reader`, { waitUntil: 'domcontentloaded' })
await page.waitForFunction(() => window.__tldraw_editor__?.getCurrentPageShapes().some(s => s.id.includes('--parts-page-')), null, { timeout: 120_000 })
await sleep(8000)
// Each section frame, as the reader's browser has it.
const seen = await page.evaluate(() => [...document.querySelectorAll('iframe')].flatMap(frame => {
  let doc = null
  try { doc = frame.contentDocument } catch { return [] }
  if (!doc || !/-paper-lean\//.test(frame.src)) return []
  const folds = [...doc.querySelectorAll('details')]
  const summaries = [...doc.querySelectorAll('summary')].filter(s => {
    const r = s.getBoundingClientRect(); const st = doc.defaultView.getComputedStyle(s)
    return r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden'
  })
  // What a fold held is laid out: its content has height.
  const hidden = folds.filter(fold => [...fold.children].filter(c => c.tagName !== 'SUMMARY').some(c => c.getBoundingClientRect().height === 0 && (c.textContent || '').trim()))
  return [{ file: frame.src.replace(/^.*-paper-lean\//, '').replace(/\?.*$/, ''), folds: folds.length, closed: folds.filter(f => !f.open).length, togglesShown: summaries.length, contentHidden: hidden.length }]
}))
await browser.close()
const frames = seen.length
const withFolds = seen.filter(s => s.folds)
const bad = seen.filter(s => s.closed || s.togglesShown || s.contentHidden)
console.log(`${bad.length ? 'FAIL' : 'PASS'} unfolded ${JSON.stringify({ frames, framesWithOldFolds: withFolds.length, folds: withFolds.reduce((n, s) => n + s.folds, 0), bad: bad.slice(0, 5), errors: errors.slice(0, 3) })}`)
assert.ok(frames > 0, `no Paper ⇄ Lean section frame was readable in ${project} at ${origin} (${new Date().toISOString()})`)
assert.equal(bad.length, 0, `sections with a closed fold, a fold control showing, or folded content hidden: ${JSON.stringify(bad.slice(0, 5))} (${project} at ${origin}, ${new Date().toISOString()})`)
