// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/compare.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createProject, saveSettings } from './app-copy.mjs'
import { HELPER, READER } from './people.mjs'
import { changer } from './reading-holds-still.mjs'

export default async ({ copy, people, page, screen, url, shot }) => {
  const issues = []
  const check = (ok, why) => { if (!ok) issues.push(why) }
  const project = 'article', file = 'paper.md'
  const text = readFileSync(copy.appDir + '/paper/' + file, 'utf8')
  await createProject(copy.origin, { name: project, title: 'Article', files: [[file, text]] })
  const before = 'This produces a specific and recurring failure.'
  const after = 'This produces a recurring failure.'
  const why = 'The next sentence gives the specifics.'
  const api = copy.origin + '/api/projects/' + project + '/passage-options'
  const response = await fetch(api, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file, before, after, why, author: HELPER.id, author_name: HELPER.name, edited: false }),
  })
  if (!response.ok) throw Error(await response.text())
  const { slot_id, option_id } = await response.json()
  const { comparisonMessage } = await import(copy.appDir + '/shared/compare-text.mjs')
  const line = text.slice(0, text.indexOf(before)).split('\n').length
  const editsHref = '/?project=' + project + '&edits=' + slot_id
  const message = comparisonMessage({ file, line, why, versions: [], now: before, option: after, editsHref })
  for (let i = 0; i < 8; i++) await people.helperSays(people.passage(3).text)
  await people.helperSays(message, { metadata: { compare: { project, file, line, slot_id, option_id, edited: false } } })
  await people.helperSays('The rest of the paragraph stays as it was.')
  page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) console.log(screen, m.text().slice(0, 160)) })
  page.on('response', r => { if (r.url().includes('passage-section')) console.log(screen, 'section', r.status()) })
  const tap = el => screen === 'laptop' ? el.click({ timeout: 6000 }) : el.tap({ timeout: 6000 })
  const center = async card => {
    await card.evaluate(el => {
      const box = el.getBoundingClientRect()
      const editor = window.__tldraw_editor__, { x, y, z } = editor.getCamera()
      editor.setCamera({ x: x + (innerWidth / 2 - box.left - box.width / 2) / z, y, z })
    })
    await page.waitForTimeout(700)
  }
  await page.addInitScript(() => {
    if (location.protocol === 'about:') return
    localStorage.setItem('tlda-theme-family', '')
    localStorage.setItem('tlda-color-scheme', new URL(location.href).searchParams.get('checkTheme') || 'light')
  })
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark' && screen !== 'laptop') await saveSettings(copy.origin, READER.id, { 'compare-context-lines': 2 })
    await page.emulateMedia({ colorScheme: theme })
    await page.goto(url + '&checkTheme=' + theme + (screen === 'iphone' ? '' : '&fleetLayout=both-margins'))
    const card = page.locator('.compare-card:visible').first()
    await card.waitFor({ timeout: 45000 })
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)
    await page.waitForTimeout(1800)
    await center(card)
    const top = card.locator('[data-compare-more="before"]')
    const bottom = card.locator('[data-compare-more="after"]')
    const change = card.locator('blockquote del, blockquote s').first()
    const y = () => change.evaluate(el => el.getBoundingClientRect().top)
    await shot(theme + '-start')
    console.log(screen, theme, await page.evaluate(() => document.documentElement.dataset.theme), await card.boundingBox(), await card.innerText())
    await top.waitFor({ timeout: 6000 })
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme)
    assert.equal(await card.locator('.compare-card__context').count(), 0)
    for (const [side, button] of [['before', top], ['after', bottom]]) {
      const old = await y()
      await tap(button)
      await page.waitForTimeout(500)
      await shot(theme + '-' + side)
      const part = card.locator('.compare-card__context[data-side="' + side + '"]').first()
      const lines = await part.evaluate(el => {
        const range = document.createRange()
        range.selectNodeContents(el)
        return new Set([...range.getClientRects()].filter(r => r.width && r.height).map(r => Math.round(r.top))).size
      })
      const delta = await y() - old
      console.log(screen, side, { lines, delta, more: await button.count() })
      check(Math.abs(delta) < 0.1, theme + ' ' + side + ' change moved by ' + delta)
      if (await button.count()) check(lines >= (theme === 'light' ? 10 : 2), side + ' showed just ' + lines)
      if (theme === 'dark' && side === 'after') check((await part.innerText()).trim().endsWith('easier to produce.'), 'expected first sentence after the change')
      assert.equal(await card.locator('*').evaluateAll(all => all.some(el => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight)), false)
    }
    if (screen === 'laptop' && theme === 'dark') {
      const old = await y()
      await tap(top)
      await page.waitForTimeout(500)
      assert.equal(await card.locator('.compare-card__context[data-side="before"]').count(), 2)
      check(Math.abs(await y() - old) < 0.1, 'second tap moved the change')
    }
    if (screen === 'laptop' && theme === 'light') {
      await change.hover()
      const old = await y()
      await page.mouse.wheel(0, 160)
      await page.waitForTimeout(650)
      assert.ok(await y() < old - 50, 'wheel over the card did not move the chat')
      await shot('light-scroll')
      await tap(page.locator('.phone-toc-btn:visible').first())
      await page.locator('.doc-panel-open').waitFor()
      await tap(page.locator('.doc-panel-tab[aria-label="Settings"]'))
      const toggle = page.locator('[aria-controls="prefs-section-chat-activity"]')
      if (await toggle.getAttribute('aria-expanded') !== 'true') await tap(toggle)
      const input = page.getByLabel('Compare context per tap', { exact: false })
      assert.equal(await input.inputValue(), '10')
      await input.scrollIntoViewIfNeeded()
      await input.fill('2')
      await input.press('Enter')
      await page.waitForTimeout(1000)
      await shot('setting')
    }
  }

  // The TeX distribution's sample document, with a numbered reference and a
  // citation from the public paper. Two nearby comparisons share one gap.
  await page.goto('about:blank')
  const sample = readFileSync(execFileSync('kpsewhich', ['sample2e.tex'], { encoding: 'utf8' }).trim(), 'utf8')
  const tex = sample.replace('\\documentclass{article}', '\\documentclass{article}\\usepackage{natbib,url}')
    .replace('\\section{Ordinary Text}', '\\section{Ordinary Text}\\label{sec:ordinary}')
    .replace("Don't start a paragraph", "See Section~\\ref{sec:ordinary} and \\citep{yjs}. Don't start a paragraph")
    .replace('\\end{document}', '\\bibliographystyle{plainnat}\\bibliography{paper}\n\\end{document}')
  const files = { 'main.tex': tex, 'paper.bib': readFileSync(copy.appDir + '/paper/paper.bib', 'utf8') }
  const name = 'typeset'
  await createProject(copy.origin, { name, title: 'Typesetting', files: Object.entries(files), roots: ['main.tex'] })
  const { compareBatchMessage } = await import(copy.appDir + '/shared/compare-batch.mjs')
  const edits = []
  for (const before of ['Mathematical formulas may also be displayed.', "Don't start a paragraph with a displayed equation,"]) {
    const after = before.replace('may also', 'can').replace("Don't", 'Do not')
    const edit = { file: 'main.tex', before, after, why: 'Simplify.', edited: false, author: HELPER.id, author_name: HELPER.name }
    const response = await fetch(copy.origin + '/api/projects/' + name + '/passage-options', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(edit),
    })
    if (!response.ok) throw Error(await response.text())
    edits.push({ ...edit, ...await response.json(), title: 'Display', line: tex.slice(0, tex.indexOf(before)).split('\n').length,
      options: [edit], place: { now: before, versions: [] } })
  }
  await changer(copy, name, files)({ 'main.tex': tex.replace('Mathematical formulas may also be displayed.', 'This changed later.') })
  const batch = compareBatchMessage(name, edits)
  await saveSettings(copy.origin, READER.id, { 'compare-context-lines': 50 })
  await people.helperSays(batch.message, { metadata: { compare: batch.compare } })
  await page.goto(url + (screen === 'iphone' ? '' : '&fleetLayout=both-margins'))
  const batchCard = page.locator('.compare-card[data-compare-project="typeset"]:visible').first()
  const gap = batchCard.locator('[data-compare-more="after"]').first()
  await gap.waitFor({ timeout: 30000 })
  await center(batchCard)
  await tap(gap)
  await page.waitForTimeout(500)
  await shot('typeset')
  const middle = batchCard.locator('.compare-card__context')
  console.log(screen, 'typeset', await middle.allTextContents())
  assert.equal(await middle.locator('.katex-display').count(), 1)
  assert.match(await middle.innerText(), /Section 1 and \(Jahns, 2024\)/)
  assert.doesNotMatch(await middle.innerText(), /Don't start|This changed later/)
  assert.equal(await batchCard.locator('[data-compare-more="before"]').count(), 1)
  assert.deepEqual(issues, [])
}
