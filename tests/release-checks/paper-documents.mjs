// A second document joins and leaves a paper while somebody is reading it.
//
// The author's side is a real linked checkout and the real commands. A sampler
// in the page looks at every frame, so words that go away for an instant count.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const PROJECT = 'two-documents'
const PART = 'appendix/conditions.tex'
const SECOND = 'supplement.tex'

export const id = 'documents'
export const title = 'A paper stays on screen and keeps building while documents are added and removed'
export const screens = ['laptop', 'ipad']
export const SETTINGS = { standard: { label: 'standard settings' } }

const BODY = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} is about the garden and how it is kept through the year.`).join('\n\n')
const paper = edition => `\\documentclass{article}\n\\begin{document}\nEdition ${edition}. ${BODY}\n\\input{appendix/conditions}\n\\end{document}\n`
const second = '\\documentclass{article}\n\\begin{document}\nThe seed list.\n\\end{document}\n'

export async function prepare({ copy, dir }) {
  const checkout = join(dir, 'paper')
  mkdirSync(join(checkout, 'appendix'), { recursive: true })
  const write = (file, text) => writeFileSync(join(checkout, file), text)
  write('paper.tex', paper('first')); write(PART, '\\section{Conditions}\nThe soil is dry.\n'); write(SECOND, second)
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'First draft']]) execFileSync('git', args, { cwd: checkout, env: copy.env })
  const record = async () => (await fetch(`${copy.origin}/api/projects/${PROJECT}`)).json()
  /** Runs `change` and waits for the build that follows it. */
  const built = async change => {
    const before = (await record().catch(() => null))?.lastBuild
    const output = await change()
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(250)) {
      const now = await record()
      if (now.lastBuild !== before && !now.buildQueued && ['success', 'error', 'failed'].includes(now.buildStatus)) return { ...now, output }
    }
    throw new Error(`No build followed within a minute; its status is ${(await record()).buildStatus}`)
  }
  const command = (...args) => built(() => copy.cli(['project', ...args], checkout))
  const first = await command('link', PROJECT, 'paper.tex')
  if (first.buildStatus !== 'success') throw new Error(`The paper did not build: ${first.buildStatus}`)
  return { project: PROJECT, checkout, write, built, command, close() {} }
}

// Runs in the page: the paper's words on screen, frame by frame.
function watch() {
  const look = () => {
    const pages = [...document.querySelectorAll('.tl-canvas .svg-page-content')].filter(page => {
      const box = page.getBoundingClientRect()
      return box.width && box.bottom > 0 && box.top < innerHeight
    })
    const words = pages.map(page => page.textContent).join('').replace(/\s+/g, '')
    return { words: words.length, edition: words.match(/Edition(\w+?)\./)?.[1] || null, top: pages.length ? Math.round(pages[0].getBoundingClientRect().top) : null }
  }
  window.__documents = { look, frames: 0, gone: 0, tops: [] }
  const every = () => {
    const now = look(), seen = window.__documents
    seen.frames++
    if (now.words < 200) seen.gone++
    else if (!seen.tops.includes(now.top)) seen.tops.push(now.top)
    requestAnimationFrame(every)
  }
  every()
}

export async function run({ browser, browserOrigin, project, checkout, write, built, command, screen, report, only = '' }) {
  const context = await browser.newContext(SCREENS[screen].context)
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
  await page.goto(`${browserOrigin}/?project=${project}&name=reader`)
  await page.waitForFunction(() => /Edition/.test([...document.querySelectorAll('.svg-page-content')].map(p => p.textContent).join('').replace(/\s+/g, '')), null, { timeout: 60_000 })
  await sleep(2000)
  await page.evaluate(watch)

  /** Does something, then edits the paper: the words stay up throughout and the edit arrives. */
  let editions = 0
  const step = async (name, body) => {
    if (!name.includes(only)) return
    const outcome = { name, places: [] }
    try {
      await page.evaluate(() => Object.assign(window.__documents, { frames: 0, gone: 0, tops: [] }))
      const problems = await body()
      const edition = `after${'abcdefgh'[editions++]}`
      const edited = await built(() => write('paper.tex', paper(edition)))
      if (edited.buildStatus !== 'success') problems.push(`the paper stopped building: ${edited.buildStatus}`)
      if (!await page.waitForFunction(wanted => window.__documents.look().edition === wanted, edition, { timeout: 20_000 }).then(() => true, () => false)) problems.push('an edit to the paper did not reach the page')
      const seen = await page.evaluate(() => window.__documents)
      if (!seen.frames) problems.push('nothing was watched')
      if (seen.gone) problems.push(`the paper was off the screen in ${seen.gone} of ${seen.frames} frames`)
      if (seen.tops.length > 1) problems.push(`the page moved: its top was at ${seen.tops.join(', ')}`)
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await page.evaluate(() => window.__documents).catch(() => null))
    report.step(outcome)
  }
  const expect = (result, targets) => {
    const have = (result.targets || []).map(target => target.texBase).join(',')
    return [...result.buildStatus === 'success' ? [] : [`the build ended ${result.buildStatus}`], ...have === targets ? [] : [`the documents with pages are ${have}, not ${targets}`]]
  }

  await step('a part of the paper is added by mistake', async () => expect(await command('add', PART), 'paper'))
  await step('and taken off again', async () => {
    const result = await command('remove-document', PART)
    return [...expect(result, 'paper'), ...existsSync(join(checkout, PART)) ? [] : ['its file is gone']]
  })
  await step('a second document is added', async () => expect(await command('add', SECOND), 'paper,supplement'))
  await step('its file is deleted while it is still listed', async () => expect(await built(() => rmSync(join(checkout, SECOND))), 'paper'))
  await step('and it is taken off the list', async () => expect(await command('remove-document', SECOND), 'paper'))
  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
