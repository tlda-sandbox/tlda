// A Quarto page with its Lean beside it, in the real app: each claim's Lean is
// level with the claim, also after something above it was opened, and a claim
// that was changed says so. Needs Quarto. TLDA_TEST_BROWSER=webkit does it in
// Safari's engine, and KEEP=<folder> leaves pictures of it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as playwright from 'playwright'
import { makeProject, startServer } from './helpers/app-with-projects.mjs'

const filler = Array.from({ length: 12 }, (_, i) => `Bed number ${i + 1} got water twice a day, and nobody counted how much of it there was.`).join('\n\n')
const page = String.raw`---
title: "Beds of tomatoes"
format: html
---

::: {.callout-note collapse="true"}
## A closed box
${filler}
:::

[More beds never hurt, so $n\le n+1$ [(Lean)](#why)]{#clm-more}.

${filler}

[With $D$ the larger of the two,
$$
t \le D.
$$]{#clm-water}
So we do.

## Why {#why}

Because.
`
const lean = String.raw`-- ---- \ref{clm-more} ----
-- > More beds never hurt, so $n\le n+1$.
theorem more (n : Nat) : n ≤ n + 1 := Nat.le_succ n

-- ---- \ref{clm-water} ----
-- > With $D$ the smaller of the two, $$ t \le D. $$
theorem water (t : Nat) : t ≤ t := Nat.le_refl t
`
const record = JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.0.0', file: 'checks/beds/Statements.lean', sha256: createHash('sha256').update(lean).digest('hex'), checkedAt: '2027-01-02T00:00:00.000Z', ok: true,
  endpoints: [['clm-more', 'more'], ['clm-water', 'water']].map(([label, name]) => ({ label, name, statement: 'True', axioms: [], sorry: false })) })
const quarto = (() => { try { execFileSync('quarto', ['--version'], { stdio: 'pipe' }); return true } catch { return false } })()

test('a claim’s Lean is level with the claim, and stays so', { timeout: 200_000, skip: !quarto && 'Quarto isn’t here' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-lean-column-')), cleanups = []
  t.after(async () => { for (const clean of cleanups.reverse()) await clean(); rmSync(dir, { recursive: true, force: true }) })
  const app = await startServer(dir, cleanups)
  await makeProject(app, 'beds', new Map([['beds.qmd', page], ['checks/beds/Statements.lean', lean], ['checks/beds/Statements.lean.lean-check.json', record]]), { format: 'qmd' })
  const engine = process.env.TLDA_TEST_BROWSER || 'chromium', proxy = process.env.HTTPS_PROXY && { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1' }
  const browser = await playwright[engine].launch(proxy ? { proxy } : {})
  cleanups.push(() => browser.close())
  const tab = await (await browser.newContext({ viewport: { width: 1920, height: 1080 }, ignoreHTTPSErrors: true })).newPage()
  const faults = []
  tab.on('pageerror', error => faults.push(error.message))
  await tab.goto(`${app.base}/?project=beds&name=tester`, { waitUntil: 'domcontentloaded' })
  // How far below its claim each section starts, on the canvas.
  const off = () => tab.evaluate(() => {
    const shapes = window.__tldraw_editor__?.getCurrentPageShapes().filter(({ type }) => type === 'html-page') || []
    const text = shapes.find(({ props }) => !props.url.includes('-paper-lean/')), frame = [...document.querySelectorAll('iframe')].find(frame => /_tldaShape=/.test(frame.src) && !frame.src.includes('-paper-lean/'))
    return Object.fromEntries(['clm-more', 'clm-water'].flatMap(id => {
      const section = shapes.find(({ props }) => props.url.includes(`-${id}.html`)), claim = frame?.contentDocument?.getElementById(id)
      return section && claim ? [[id, Math.round(section.y - text.y - claim.getBoundingClientRect().top * text.props.w / frame.contentWindow.innerWidth)]] : []
    }))
  })
  const level = async message => {
    let found
    for (let i = 0; i < 60; i++) { found = await off(); if (Math.abs(found['clm-more']) < 2 && Math.abs(found['clm-water']) < 2) return; await tab.waitForTimeout(250) }
    assert.fail(`${message}: ${JSON.stringify(found)}`)
  }
  await level('at first')
  const lay = await tab.evaluate(() => { const [text, section] = ['page-0', 'clm-more'].map(name => window.__tldraw_editor__.getCurrentPageShapes().find(shape => shape.id.endsWith(name) || shape.props.url?.includes(`-${name}.html`))); return section.x - text.x - text.props.w })
  assert.ok(lay > 0, 'the Lean lies over the page')
  const section = id => tab.frameLocator(`iframe[src*="-${id}.html"]`).locator('main')
  await tab.evaluate(() => { const editor = window.__tldraw_editor__, { x, y } = editor.getCurrentPageShapes().find(({ props }) => props.url?.includes('-clm-more.html')); editor.setCamera({ x: 1000 - x, y: 200 - y, z: 1 }) })
  await section('clm-more').getByText('✓ checked').waitFor()
  assert.match(await section('clm-more').innerText(), /^\s*More beds never hurt/)
  if (process.env.KEEP) await tab.screenshot({ path: join(process.env.KEEP, `${engine}-quarto-lean.png`) })
  // "(Lean)" in the text goes to the claim's theorem in the column, and shows which it is.
  const marked = tab.waitForFunction(() => { const heading = [...document.querySelectorAll('iframe')].find(frame => frame.src.includes('-clm-more.html'))?.contentDocument.querySelector('h3'); return heading && heading.getAnimations({ subtree: true }).length + (heading.style.outline ? 1 : 0) + (heading.style.backgroundColor ? 1 : 0) + (heading.style.boxShadow ? 1 : 0) }, null, { timeout: 8000, polling: 'raf' })
  await tab.locator('iframe[src*="beds.html"]').first().evaluate(frame => frame.contentDocument.querySelector('#clm-more a').click())
  await marked
  await tab.waitForTimeout(600)
  await level('after “(Lean)”')
  const closed = await tab.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().find(({ props }) => props.url?.includes('-clm-more.html')).y)
  await tab.locator('iframe[src*="beds.html"]').first().evaluate(frame => frame.contentDocument.querySelector('.callout-header').click())
  await tab.waitForTimeout(800)
  await level('with the box open')
  assert.ok(await tab.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().find(({ props }) => props.url?.includes('-clm-more.html')).y) > closed + 200, 'nothing was opened')
  await tab.evaluate(() => { const editor = window.__tldraw_editor__, { x, y } = editor.getCurrentPageShapes().find(({ props }) => props.url?.includes('-clm-water.html')); editor.setCamera({ x: 1000 - x, y: 200 - y, z: 1 }) })
  await section('clm-water').getByText('⚠').first().waitFor()
  assert.equal(await section('clm-water').locator('.katex-display').count(), 1)
  assert.doesNotMatch(await section('clm-water').locator('.lean-words').evaluate(words => { const copy = words.cloneNode(true); copy.querySelectorAll('.katex').forEach(node => node.remove()); return copy.textContent }), /\$/)
  // In the tab that is open: a claim that is added gets its Lean, and one that is taken out has none anymore.
  const sections = () => tab.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().flatMap(({ props }) => /-(clm-\w+)\.html/.exec(props?.url || '')?.[1] || []).sort())
  const change = async (from, to) => {
    const { sourceRevision } = await (await fetch(`${app.base}/api/projects/beds`)).json()
    const sent = await fetch(`${app.base}/api/projects/beds/source-room/files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: sourceRevision, editedBy: 'browser-test',
      files: [{ path: 'beds.qmd', encoding: 'utf8', content: page.replace(from, to) }] }) })
    assert.equal(sent.status, 202, await sent.text())
  }
  const have = async (wanted, message) => { let now; for (let i = 0; i < 100; i++) { now = await sections(); if (String(now) === String(wanted)) return; await tab.waitForTimeout(300) } assert.fail(`${message}: ${now}`) }
  await have(['clm-more', 'clm-water'], 'at first')
  await change('So we do.', '[So we do]{#clm-new}.')
  await have(['clm-more', 'clm-new', 'clm-water'], 'a claim was added')
  await change('So we do.', 'So we do!')
  await have(['clm-more', 'clm-water'], 'a claim was taken out')
  assert.deepEqual(faults, [])
})

test('in a project with several chapters, each has its own Lean beside it', { timeout: 200_000, skip: !quarto && 'Quarto isn’t here' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-lean-chapters-')), cleanups = []
  t.after(async () => { for (const clean of cleanups.reverse()) await clean(); rmSync(dir, { recursive: true, force: true }) })
  const app = await startServer(dir, cleanups)
  const chapter = (title, id, words) => `---\ntitle: "${title}"\nformat: html\n---\n\n${filler}\n\n[${words}]{#${id}}.\n\n${filler}\n`
  const files = new Map([
    ['one.qmd', chapter('One', 'clm-one', 'Sun is good')], ['two.qmd', chapter('Two', 'clm-two', 'Shade is better')], ['three.qmd', `---\ntitle: Three\nformat: html\n---\n\nNo claims here.\n`],
    ['checks/Both.lean', '-- ---- \\ref{clm-one} ----\n-- > Sun is good.\ntheorem one : True := trivial\n\n-- ---- \\ref{clm-two} ----\n-- > Shade is better.\ntheorem two : True := trivial\n'],
  ])
  await makeProject(app, 'chapters', files, { roots: ['one.qmd', 'two.qmd', 'three.qmd'], format: 'qmd' })
  const engine = process.env.TLDA_TEST_BROWSER || 'chromium', proxy = process.env.HTTPS_PROXY && { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1' }
  const browser = await playwright[engine].launch(proxy ? { proxy } : {})
  cleanups.push(() => browser.close())
  const tab = await (await browser.newContext({ viewport: { width: 1920, height: 1080 }, ignoreHTTPSErrors: true })).newPage()
  const faults = []
  tab.on('pageerror', error => faults.push(error.message))
  await tab.goto(`${app.base}/?project=chapters&name=tester`, { waitUntil: 'domcontentloaded' })
  await tab.waitForFunction(() => window.__tldraw_editor__?.store.allRecords().filter(({ typeName, props }) => typeName === 'shape' && /-paper-lean\//.test(props.url || '')).length === 2, null, { timeout: 60_000 })
  const look = name => tab.evaluate(name => {
    const editor = window.__tldraw_editor__, shapes = editor.getCurrentPageShapes(), page = shapes.find(({ props }) => new RegExp(`/${name}\\.html`).test(props.url || ''))
    const sections = shapes.filter(({ props }) => /-paper-lean\//.test(props.url || '')), claim = document.querySelector(`iframe[src*="/${name}.html"]`)?.contentDocument?.querySelector('[id^=clm-]')
    return { page: Boolean(page), sections: sections.map(({ props }) => /-(clm-\w+)\.html/.exec(props.url)?.[1]), off: page && claim && sections[0] ? Math.round(sections[0].y - page.y - claim.getBoundingClientRect().top * page.props.w / document.querySelector(`iframe[src*="/${name}.html"]`).contentWindow.innerWidth) : null }
  }, name)
  const open = name => tab.evaluate(name => { const editor = window.__tldraw_editor__, shape = editor.store.allRecords().find(({ typeName, props }) => typeName === 'shape' && new RegExp(`/${name}\\.html`).test(props.url || '')); editor.setCurrentPage(shape.parentId) }, name)
  // What every page of the canvas has, by the chapter on it: its sections, and the handles to drag them by.
  const all = () => tab.evaluate(() => {
    const records = window.__tldraw_editor__.store.allRecords().filter(({ typeName }) => typeName === 'shape'), on = {}
    // The app puts a copy of every other page far off on the first one, too.
    for (const { id, parentId, props } of records) if (/^shape:chapters-page-\d+$/.test(id)) on[parentId] = /\/(\w+)\.html/.exec(props.url)[1]
    const count = Object.fromEntries(Object.values(on).sort().map(name => [name, [0, 0]]))
    for (const { id, parentId, props } of records) {
      if (/-paper-lean\//.test(props.url || '')) count[on[parentId]][0]++
      if (id.startsWith('shape:paper-lean-handle-')) count[on[parentId]][1]++
    }
    return count
  })
  const settle = async (read, wanted, message) => { let now; for (let i = 0; i < 80; i++) { now = await read(); if (JSON.stringify(now) === JSON.stringify(wanted)) { await tab.waitForTimeout(600); now = await read(); if (JSON.stringify(now) === JSON.stringify(wanted)) return } await tab.waitForTimeout(250) } assert.deepEqual(now, wanted, message) }
  const visit = async (name, id) => {
    await open(name)
    let now
    for (let i = 0; i < 60; i++) { now = await look(name); if (now.page && (id ? Math.abs(now.off ?? 99) < 2 : !now.sections.length)) break; await tab.waitForTimeout(250) }
    assert.deepEqual(now.sections, id ? [id] : [], name)
    if (id) assert.ok(Math.abs(now.off ?? 99) < 2, `${name}: ${JSON.stringify(now)}`)
  }
  // There and back again, as somebody does who reads both.
  await visit('one', 'clm-one'); await settle(all, { one: [1, 1], three: [0, 0], two: [1, 0] }, 'the first chapter')
  await visit('two', 'clm-two'); await settle(all, { one: [1, 1], three: [0, 0], two: [1, 1] }, 'the second one, too')
  await visit('three', null); await settle(all, { one: [1, 1], three: [0, 0], two: [1, 1] }, 'a page without claims')
  await visit('one', 'clm-one'); await visit('two', 'clm-two')
  const change = async (path, content) => {
    const { sourceRevision } = await (await fetch(`${app.base}/api/projects/chapters`)).json()
    const sent = await fetch(`${app.base}/api/projects/chapters/source-room/files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: sourceRevision, editedBy: 'browser-test', files: [{ path, encoding: 'utf8', content }] }) })
    assert.equal(sent.status, 202, await sent.text())
  }
  // The chapter that is open loses its only claim: nothing of it stays, and nothing of the other one comes.
  await change('two.qmd', files.get('two.qmd').replace('{#clm-two}', '{.plain}'))
  await settle(all, { one: [1, 1], three: [0, 0], two: [0, 0] }, 'one chapter left')
  await visit('one', 'clm-one'); await visit('two', null)
  // Somebody who opens a page without claims first, in a project with one column.
  const other = await (await browser.newContext({ viewport: { width: 1920, height: 1080 }, ignoreHTTPSErrors: true })).newPage()
  await change('one.qmd', files.get('one.qmd').replace('{#clm-one}', '{.plain}')); await settle(all, { one: [0, 0], three: [0, 0], two: [0, 0] }, 'none left')
  await change('two.qmd', files.get('two.qmd'))
  await visit('two', 'clm-two')
  // Its last claim is taken out while nobody has the project open.
  const address = tab.url()
  await tab.goto('about:blank')
  const stamp = async () => (await (await fetch(`${app.base}/api/projects/chapters`)).json()).lastBuildSuccess
  const before = await stamp()
  await change('two.qmd', files.get('two.qmd').replace('{#clm-two}', '{.plain}'))
  for (let i = 0; i < 100 && await stamp() === before; i++) await tab.waitForTimeout(300)
  await tab.goto(address, { waitUntil: 'domcontentloaded' })
  await tab.waitForFunction(() => window.__tldraw_editor__?.getCurrentPageShapes().some(({ props }) => /\/one\.html/.test(props.url || '')), null, { timeout: 60_000 })
  await settle(all, { one: [0, 0], three: [0, 0], two: [0, 0] }, 'nothing is left over')
  await change('two.qmd', files.get('two.qmd'))
  await visit('two', 'clm-two')
  await other.goto(`${app.base}/?project=chapters&name=other`, { waitUntil: 'domcontentloaded' })
  await other.waitForFunction(() => window.__tldraw_editor__?.store.allRecords().some(({ typeName, props }) => typeName === 'shape' && /-paper-lean\//.test(props.url || '')), null, { timeout: 60_000 })
  await other.waitForTimeout(2500)
  await settle(all, { one: [0, 0], three: [0, 0], two: [1, 1] }, 'a page without claims was opened first')
  assert.deepEqual(faults, [])
})
