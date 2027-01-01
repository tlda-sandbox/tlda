#!/usr/bin/env node
// A notebook's copy can be copied. Ann copies Orla's repository, changes the
// notebook and publishes it; Bo copies Ann's. Each is a real clone of the one
// before, rendered by Quarto, opened in a browser at its own github.io address,
// which is served from this machine. Nothing is sent to GitHub: what its API
// would say about the forks is answered here. Needs Quarto and R with knitr.
//   node packages/tlda-notebook/test/fork.browser.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve } from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { buildNotebook } from '../build.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const extension = resolve(import.meta.dirname, '../../../extensions/tlda-notebook')
const work = mkdtempSync(join(tmpdir(), 'notebook-fork-'))
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.csv': 'text/csv' }
const git = (who, ...args) => execFileSync('git', ['-c', `user.name=${who}`, '-c', `user.email=${who}@example.com`, ...args], { cwd: join(work, who), stdio: 'pipe', encoding: 'utf8' })
const render = who => execFileSync('quarto', ['render'], { cwd: join(work, who), stdio: 'pipe' })
const copy = (from, to) => execFileSync('git', ['clone', '-q', join(work, from), join(work, to)], { stdio: 'pipe' })
const repository = (owner, from) => ({ full_name: `${owner}/Beds`, html_url: `https://github.com/${owner}/Beds`, has_pages: true, ...(from && { fork: true, parent: repository(from) }) })
const github = { Orla: repository('Orla'), Ann: repository('Ann', 'Orla'), Bo: repository('Bo', 'Ann') }
let browser
const step = async (name, run) => { await run(); console.log(`ok  ${name}`) }

try {
  // Orla's repository, as the README has it.
  const first = join(work, 'Orla')
  mkdirSync(first)
  await buildNotebook({ outDir: join(first, '_extensions/tlda-notebook/assets') })
  for (const name of ['_extensions', 'example.qmd', 'data.csv']) cpSync(join(extension, name), join(first, name), { recursive: true })
  renameSync(join(first, 'example.qmd'), join(first, 'index.qmd'))
  writeFileSync(join(first, '_quarto.yml'), 'project:\n  output-dir: docs\n')
  writeFileSync(join(first, '.gitignore'), '/.quarto/\n')
  writeFileSync(join(first, 'docs.nojekyll'), '')
  render('Orla')
  renameSync(join(first, 'docs.nojekyll'), join(first, 'docs/.nojekyll'))
  git('Orla', 'init', '-q', '-b', 'main'); git('Orla', 'add', '-A'); git('Orla', 'commit', '-qm', 'The notebook')

  // Ann copies it, writes, adds a chunk and publishes.
  copy('Orla', 'Ann')
  const anns = join(work, 'Ann/index.qmd')
  writeFileSync(anns, readFileSync(anns, 'utf8').replace('Edits save in this browser.', 'Ann wrote this.'))
  appendFileSync(anns, '\n```{r}\n#| label: anns-sum\ncat("Ann has", sum(df$value) * 1000)\n```\n')
  render('Ann'); git('Ann', 'add', '-A'); git('Ann', 'commit', '-qm', 'Ann’s')
  copy('Ann', 'Bo')

  browser = await chromium.launch(process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY } } : {})
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } })
  await context.route(/^https:\/\/(orla|ann|bo)\.github\.io\//, route => {
    const { hostname, pathname } = new URL(route.request().url())
    const who = { orla: 'Orla', ann: 'Ann', bo: 'Bo' }[hostname.split('.')[0]]
    const [, folder, ...rest] = decodeURIComponent(pathname).split('/')
    const file = join(work, who, 'docs', normalize(rest.join('/') || 'index.html'))
    try { assert.equal(folder.toLowerCase(), 'beds'); return route.fulfill({ body: readFileSync(file), contentType: types[extname(file)] || 'application/octet-stream' }) }
    catch { return route.fulfill({ status: 404 }) }
  })
  await context.route('https://api.github.com/**', route => {
    const owner = Object.keys(github).find(name => route.request().url() === `https://api.github.com/repos/${name.toLowerCase()}/Beds`)
    return owner ? route.fulfill({ json: github[owner], headers: { 'access-control-allow-origin': '*' } }) : route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } })
  })
  const open = async who => {
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    await page.goto(`https://${who.toLowerCase()}.github.io/Beds/`)
    await page.locator('html[data-tlda-notebook="ready"]').waitFor()
    return page
  }
  const button = page => page.getByRole('link', { name: 'Make a copy' })

  await step('the original is a copy of nothing, and its button copies it', async () => {
    const page = await open('Orla')
    assert.equal(await button(page).getAttribute('href'), 'https://github.com/orla/Beds/fork')
    await page.waitForTimeout(300)
    assert.equal(await page.locator('.nb-copied-from').count(), 0)
  })
  await step('Ann’s page has her words and her result, says it is from Orla’s, and its button copies hers', async () => {
    const page = await open('Ann')
    assert.match(await page.locator('main').innerText(), /Ann wrote this\.[^]*Ann has \d+/)
    await page.locator('.nb-copied-from').waitFor()
    assert.equal(await page.locator('.nb-copied-from').innerText(), 'Copied from Orla/Beds.')
    assert.equal(await page.locator('.nb-copied-from a').getAttribute('href'), 'https://orla.github.io/Beds/')
    assert.equal(await button(page).getAttribute('href'), 'https://github.com/ann/Beds/fork')
  })
  let bo
  await step('Bo’s copy has all of Ann’s, says it is from hers, and can be copied in turn', async () => {
    bo = await open('Bo')
    assert.match(await bo.locator('main').innerText(), /Ann wrote this\.[^]*Ann has \d+/)
    assert.equal(await bo.evaluate(() => window.tldaNotebook.currentText()), readFileSync(anns, 'utf8'))
    await bo.locator('.nb-copied-from').waitFor()
    assert.equal(await bo.locator('.nb-copied-from').innerText(), 'Copied from Ann/Beds.')
    assert.equal(await button(bo).getAttribute('href'), 'https://github.com/bo/Beds/fork')
  })
  await step('without signing in, Ann’s chunk runs on Bo’s page with the data that came along', async () => {
    const cell = bo.locator('.nb-cell').last()
    await cell.locator('.nb-code').click()
    await cell.locator('.cm-content').waitFor()
    await bo.keyboard.press('Control+End')
    await bo.keyboard.type('\ncat(" and Bo ran", nrow(df), "rows")')
    await bo.locator('.nb-bar button[aria-label="Run all chunks"]').click()
    const output = cell.locator('.nb-output')
    for (let i = 0; i < 400 && !/Bo ran/.test(await output.innerText()); i++) await bo.waitForTimeout(100)
    assert.match(await output.innerText(), /Ann has \d+ and Bo ran \d+ rows/)
  })
  await step('what Bo typed is only on Bo’s page, and the button says it is not in the copy', async () => {
    await bo.waitForTimeout(600)
    const again = await open('Ann')
    assert.doesNotMatch(await again.evaluate(() => window.tldaNotebook.currentText()), /Bo ran/)
    await context.route('https://github.com/**', route => route.fulfill({ body: 'GitHub' }))
    await button(bo).click()
    const [download] = await Promise.all([bo.waitForEvent('download'), bo.locator('.nb-notice').getByRole('button', { name: 'Download' }).click()])
    const files = unzipSync(readFileSync(await download.path()))
    assert.match(strFromU8(files[Object.keys(files).find(name => name.endsWith('index.qmd'))]), /Ann wrote this[^]*Bo ran/)
    assert.ok(Object.keys(files).some(name => name.endsWith('data.csv')))
  })
} finally {
  await browser?.close()
  rmSync(work, { recursive: true, force: true })
}
