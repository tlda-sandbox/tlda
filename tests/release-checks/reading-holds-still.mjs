// What you're reading stays where it is, whatever is rebuilt around it, and
// pages stay on screen as you scroll.
//
// Somebody reads a line while files change. Every painted frame is looked at:
// the line has to be there, in the same place and at the same size.
import { createProject } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'reading'
export const title = 'What you’re reading stays put through a rebuild, and pages stay on screen as you scroll'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

const PROJECT = 'reading'
const TEXT = 'The north bed dried out faster than the south one, so I moved the hose and checked it again after lunch. '
const BEDS = ['Marigold', 'Foxglove', 'Hollyhock', 'Larkspur', 'Snapdragon', 'Delphinium', 'Columbine', 'Bergamot']
const paper = (extra = '', below = '') => `\\documentclass{article}\\usepackage[letterpaper,margin=1in]{geometry}\\newtheorem{lemma}{Lemma}\\begin{document}\n${BEDS.map((bed, i) =>
  `\\section{${bed}}\n${i === 1 ? '\\begin{lemma}\\label{lem:beds}Two beds and one bed make three beds.\\end{lemma}\n' : ''}${TEXT.repeat(8)}\n\nAbout ${bed.toLowerCase()} there is this to say.\n\n${i === 3 ? 'Unlike beds: $a \\neq b$ there.\n\nLike beds: $a = b$ there.\n\n' : ''}${TEXT.repeat(10)}${i === BEDS.length - 1 ? `\n\n${extra}` : i === 2 ? `\n\n${below}` : ''}\n`).join('\\newpage\n')}\\end{document}\n`
const notes = (extra = '') => `# Garden notes\n\n${TEXT.repeat(6)}\n\nThe wheelbarrow is by the gate.\n\n${Array.from({ length: 12 }, () => TEXT.repeat(4)).join('\n\n')}\n\n${extra}\n`
// No Lean here. On Dec 15 notes vanished from a project with a paper and notes
// but no Lean, and having some hides that fault.
const ROOTS = ['paper.tex', 'notes.md', 'seeds.md']
const start = () => ({ 'paper.tex': paper(), 'notes.md': notes(), 'seeds.md': '# Seeds\n\nA short list.\n' })

/** Changes a project's files as an agent's edit does, and waits until it has built again. */
export const changer = (copy, project, files) => async changed => {
  Object.assign(files, changed)
  const get = async path => (await fetch(`${copy.origin}/api/projects/${project}${path}`)).json()
  const { revision } = await get('/source-head')
  const response = await fetch(`${copy.origin}/api/projects/${project}/source-room/files`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ files: Object.entries(changed).map(([path, content]) => ({ path, content })), sourceManifest: Object.keys(files), editedBy: 'gardener', expectedRevision: revision }),
  })
  const answer = await response.text()
  if (!response.ok) throw new Error(`Changing ${Object.keys(changed)} answered HTTP ${response.status}: ${answer.slice(0, 200)}`)
  // The reply names the new revision; the project's own head catches up later.
  // A change that needs no typesetting ends as `not_required`.
  const next = JSON.parse(answer).revision
  let now
  const built = await until(async () => {
    now = await get('')
    if (now.sourceRevision === next && now.buildStatus === 'error') throw new Error(`the project did not build after ${Object.keys(changed)} changed`)
    return now.sourceRevision === next && ['success', 'not_required'].includes(now.buildStatus) && !now.runningBuilds?.length
  }, 120_000)
  if (!built) throw new Error(`the project never finished building again after ${Object.keys(changed)} changed; its status is ${now.buildStatus}`)
}

export async function prepare({ copy, appDir, dir }) {
  const files = start()
  await createProject(copy.origin, { name: PROJECT, title: 'Reading', files: Object.entries(files), roots: ROOTS })
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  const change = changer(copy, PROJECT, files)
  /** Adds a page of notes to the project and to its list of documents. */
  const add = async (path, content) => {
    await change({ [path]: content })
    const response = await fetch(`${copy.origin}/api/projects/${PROJECT}/document-roots`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path }) })
    if (!response.ok) throw new Error(`Adding ${path} answered HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`)
    await sleep(3000)
  }
  return { project: PROJECT, people, change, add, close: () => people.close() }
}

// Runs in the page: looks for `words` after every paint and keeps where they
// were. Only words a person could see count: drawn, not see-through, and in a
// frame that is itself on screen.
export function watchWords(words) {
  const wanted = words.replace(/\s+/g, '')
  const seen = []
  const state = window.__checksReading = { on: true, seen }
  const opaque = element => { for (let item = element; item?.nodeType === 1; item = item.parentElement) { const style = getComputedStyle(item); if (style.visibility === 'hidden' || Number(style.opacity) < 0.05) return false } return true }
  const inside = (root, left, top, scale) => {
    // A typeset line can be cut into pieces, so match on the start of the words.
    for (const element of root.querySelectorAll('text, p, h1, h2, pre, code')) {
      if (!element.textContent.replace(/\s+/g, '').includes(wanted)) continue
      const box = element.getBoundingClientRect()
      if (!box.width || !opaque(element)) continue
      const svg = element.ownerSVGElement
      if (!svg) return { left: left + box.left * scale, top: top + box.top * scale, width: box.width * scale }
      // A typeset line starts at a point of its own. Its box also depends on the
      // typeface and on the word spaces the app adds, which nobody sees move.
      const start = new DOMPoint(Number(element.getAttribute('x')), Number(element.getAttribute('y'))).matrixTransform(element.getScreenCTM())
      return { left: start.x, top: start.y, width: svg.getBoundingClientRect().width, element }
    }
    return null
  }
  const find = () => {
    for (const page of document.querySelectorAll('.tl-canvas .svg-page-content')) { if (page.closest('.fleet-shape')) continue; const at = inside(page, 0, 0, 1); if (at) return at }
    for (const frame of document.querySelectorAll('.tl-canvas iframe')) {
      if (frame.closest('.fleet-shape') || !opaque(frame)) continue
      const box = frame.getBoundingClientRect()
      if (!box.width) continue
      try { const at = frame.contentDocument?.body && inside(frame.contentDocument.body, box.left, box.top, box.width / frame.offsetWidth); if (at) return at } catch { /* not ours to read */ }
    }
    return null
  }
  state.find = () => { const at = find(); return at && { left: at.left, top: at.top, width: at.width } }
  // Are the words on screen before their own typeface has loaded? After the
  // paint is too late to ask, because it may have loaded in between.
  let wrongType = false
  const checkType = () => {
    const element = find()?.element
    if (!element) return
    const family = getComputedStyle(element).fontFamily.split(',')[0].replace(/["']/g, '').trim()
    const faces = [...document.fonts].filter(face => face.family.replace(/["']/g, '') === family)
    if (faces.length && !faces.some(face => face.status === 'loaded')) wrongType = true
  }
  // Asked at the moment a new page is put in, and not only before the paint:
  // a page shown before its typeface is ready sometimes wins the race.
  new MutationObserver((changes, observer) => {
    if (!state.on) return observer.disconnect()
    if (changes.some(change => change.target.classList?.contains('svg-page-content'))) checkType()
  }).observe(document.querySelector('.tl-canvas'), { childList: true, subtree: true })
  const look = () => {
    if (!state.on) return
    const at = find()
    seen.push({ at: performance.now(), ...at ? { left: at.left, top: at.top, width: at.width } : { gone: true }, ...wrongType && { wrongType } })
    wrongType = false
    requestAnimationFrame(() => setTimeout(look))
  }
  requestAnimationFrame(() => setTimeout(look))
}

// Runs in the page: after every paint, which of the paper's pages are on
// screen, and which of those have nothing drawn on them.
function watchPages() {
  const editor = window.__tldraw_editor__
  const pages = editor.getCurrentPageShapes().filter(shape => shape.type === 'svg-page')
  const seen = []
  const state = window.__checksPages = { on: true, seen }
  const look = () => {
    if (!state.on) return
    const view = editor.getViewportPageBounds()
    const slack = 40 / editor.getZoomLevel()
    const on = pages.filter(page => { const b = editor.getShapePageBounds(page.id); return b.maxY > view.minY + slack && b.minY < view.maxY - slack && b.maxX > view.minX && b.minX < view.maxX })
    seen.push({
      at: performance.now(),
      pages: on.map(page => page.props.pageIndex + 1),
      blank: on.filter(page => {
        const words = document.querySelector(`.tl-canvas [data-shape-id="${page.id}"] .svg-page-content svg text`)
        return !words || !words.getBoundingClientRect().width || !words.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      }).map(page => page.props.pageIndex + 1),
    })
    requestAnimationFrame(() => setTimeout(look))
  }
  requestAnimationFrame(() => setTimeout(look))
}

/** What a recording of the pages shows, for pages that had all been drawn before. */
function judgePages(frames, { briefMs = 50, expect }) {
  const problems = []
  const visited = new Set(frames.flatMap(frame => frame.pages))
  if (visited.size < expect) problems.push(`only ${visited.size} of the ${expect} pages came past, so this proves nothing`)
  for (const number of [...visited].sort((a, b) => a - b)) {
    const ms = Math.round(frames.reduce((sum, frame, i) => sum + (frame.blank.includes(number) && frames[i + 1] ? frames[i + 1].at - frame.at : 0), 0))
    if (ms > briefMs) problems.push(`page ${number} was blank for ${ms} ms while it was on screen`)
  }
  return problems
}

/** What a recording shows of words that should have held still. */
export function judge(frames) {
  const first = frames.find(frame => !frame.gone)
  if (!first) return ['the words were never on screen']
  const problems = []
  const lasted = is => Math.round(frames.reduce((sum, frame, i) => sum + (is(frame) && frames[i + 1] ? frames[i + 1].at - frame.at : 0), 0))
  const gone = lasted(frame => frame.gone)
  if (gone) problems.push(`what you were reading disappeared for ${gone} ms`)
  const wrongType = frames.filter(frame => frame.wrongType).length
  if (wrongType) problems.push(`it was put on screen before its typeface had loaded, so it flashes in another one`)
  const last = frames.at(-1)
  if (last.gone) problems.push('it was still gone at the end')
  const drawn = frames.filter(frame => !frame.gone)
  for (const [side, words] of [['top', 'up or down'], ['left', 'sideways']]) {
    const most = Math.max(...drawn.map(frame => Math.abs(frame[side] - first[side])))
    const away = lasted(frame => !frame.gone && Math.abs(frame[side] - first[side]) > 1.5)
    if (most > 1.5) problems.push(`it moved ${Math.round(most)} px ${words}${last.gone || Math.abs(last[side] - first[side]) > 1.5 ? ' and stayed there' : `, and came back after ${away} ms`}`)
  }
  const wide = Math.max(...drawn.map(frame => Math.abs(frame.width - first.width)))
  if (wide > 2) problems.push(`it changed size, by ${Math.round(wide)} px across`)
  return problems
}

export async function run({ browser, browserOrigin: origin, project, change, add, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const context = await browser.newContext(contextOptions)
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
  const { width, height } = contextOptions.viewport

  /** Goes to a document from the list, then moves until `words` are at a third of the way down. */
  const read = async (document_, words) => {
    const opener = page.locator('.phone-toc-btn:visible')
    if (await opener.count()) { await press(opener.first()); await sleep(600) }
    await press(page.locator('.doc-panel-tab:visible', { hasText: 'Project' }).first())
    await press(page.locator('.project-document-row:visible').getByText(document_, { exact: true }).first())
    await sleep(900)
    if (!await opener.count()) { if (touch) await page.touchscreen.tap(width * 0.1, height * 0.7); else await page.mouse.click(width * 0.1, height * 0.7); await sleep(500) }
    for (let tries = 0; tries < 60; tries++) {
      await page.evaluate(words => { window.__checksReading && (window.__checksReading.on = false); (0, eval)(`(${window.__checksWatch})`)(words); window.__checksReading.on = false }, words)
      const at = await page.evaluate(() => window.__checksReading.find())
      const off = at ? at.top - height * 0.35 : height * 0.6
      const aside = at && (at.left < 0 || at.left > width * 0.5) ? at.left - width * 0.06 : 0
      if (at && Math.abs(off) < 4 && !aside) { await sleep(1200); return }
      await page.evaluate(({ off, aside, top }) => {
        const editor = window.__tldraw_editor__; const { x, y, z } = editor.getCamera()
        const first = top && editor.getCurrentPageShapes().find(shape => shape.type === 'svg-page' && shape.props.pageIndex === 0)
        editor.setCamera({ x: x - aside / z, y: first ? -editor.getShapePageBounds(first.id).minY : y - off / z, z })
      }, { off, aside, top: !at && !tries && document_ === PROJECT })
      await sleep(at ? 250 : 400)
    }
    throw new Error(`could not bring “${words}” onto the screen`)
  }
  const step = async (name, body) => {
    if (!name.includes(only)) return
    const outcome = { name, places: [] }
    try {
      const problems = await body()
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await page.evaluate(() => window.__checksReading?.seen ?? null).catch(() => null))
    report.step(outcome)
  }
  /** Reads `words` while `during` happens and for three seconds after. `arrives` are new words the change has to bring in. */
  const reading = async (document_, words, during, arrives) => {
    await read(document_, words)
    await page.evaluate(words => { (0, eval)(`(${window.__checksWatch})`)(words) }, words)
    await sleep(500)
    let arrived = true
    try {
      await during()
      if (arrives) arrived = await until(() => page.evaluate(words => [...document.querySelectorAll('.tl-canvas iframe')].some(frame => { try { return frame.contentDocument?.body?.textContent.includes(words) } catch { return false } }), arrives))
      await sleep(3000)
    } finally { await page.evaluate(() => { window.__checksReading.on = false }) }
    const problems = judge(await page.evaluate(() => window.__checksReading.seen))
    if (!arrived) problems.push(`the change (“${arrives}”) never showed up in what you were reading`)
    return problems
  }

  await page.addInitScript(`window.__checksWatchPages = ${JSON.stringify(watchPages.toString())}`)
  await page.addInitScript(`window.__checksWatch = ${JSON.stringify(watchWords.toString())}`)
  await page.goto(`${origin}/?project=${project}&name=reader`)
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
  await sleep(3000)

  let edit = 0
  const PAPER = PROJECT
  await step('a paper you’re reading stays put while a later page of it changes', async () => {
    const problems = await reading(PAPER, 'About hollyhock there', () => change({ 'paper.tex': paper(`Edit ${++edit} is here. ${TEXT.repeat(6)}`) }))
    // Nothing moving would also be true if the new pages never came.
    await read(PAPER, `Edit ${edit} is here.`).catch(() => problems.push('the change never showed up in the paper'))
    return problems
  })
  // An unchanged page can simply be left up, so this one has to be replaced.
  await step('a paper you’re reading stays put while something further down the same page changes', async () => {
    const problems = await reading(PAPER, 'About hollyhock there', () => change({ 'paper.tex': paper('', `Edit ${++edit} is here.`) }))
    await read(PAPER, `Edit ${edit} is here.`).catch(() => problems.push('the change never showed up in the paper'))
    return problems
  })
  await step('a paper you’re reading stays put while the notes beside it change', () =>
    reading(PAPER, 'About hollyhock there', () => change({ 'notes.md': notes(`Edit ${++edit}.`) })))
  await step('notes you’re reading stay put while the paper changes', () =>
    reading('Garden notes', 'The wheelbarrow is by the gate.', () => change({ 'paper.tex': paper(`Edit ${++edit}. ${TEXT.repeat(3)}`) })))
  await step('notes you’re reading stay put while another page of notes changes', () =>
    reading('Garden notes', 'The wheelbarrow is by the gate.', () => change({ 'seeds.md': `# Seeds\n\nA longer list, edit ${++edit}.\n\n${TEXT.repeat(20)}\n` })))
  await step('notes you’re reading stay put while a later part of them changes', () =>
    reading('Garden notes', 'The wheelbarrow is by the gate.', () => change({ 'notes.md': notes(`Edit ${++edit}. ${TEXT.repeat(8)}`) }), `Edit ${edit + 1}.`))

  await step('notes you’re reading stay put while a new page of notes is added', () =>
    reading('Garden notes', 'The wheelbarrow is by the gate.', () => add('bulbs.md', '# Bulbs\n\nPlant them in the autumn.\n')))
  await step('pages you have already seen stay on screen as you scroll down and back', async () => {
    await read(PAPER, 'About marigold there')
    const { top, bottom } = await page.evaluate(() => {
      const editor = window.__tldraw_editor__
      const bounds = editor.getCurrentPageShapes().filter(shape => shape.type === 'svg-page').map(shape => editor.getShapePageBounds(shape.id))
      return { top: Math.min(...bounds.map(b => b.minY)), bottom: Math.max(...bounds.map(b => b.maxY)) }
    })
    // Moves the paper the way a scroll does, a step for every paint. WebKit on
    // the check machine can't be sent a wheel or two fingers, so every screen
    // moves the view itself.
    const travel = (to, ms) => page.evaluate(({ to, ms }) => new Promise(done => {
      const editor = window.__tldraw_editor__, from = editor.getViewportPageBounds().minY, start = performance.now()
      const move = () => {
        const part = Math.min(1, (performance.now() - start) / ms), { x, z } = editor.getCamera()
        editor.setCamera({ x, y: -(from + (to - from) * part), z })
        if (part < 1) requestAnimationFrame(move); else done()
      }
      requestAnimationFrame(move)
    }), { to, ms })
    await travel(bottom, 8000); await travel(top, 8000); await sleep(1000)
    await page.evaluate(() => (0, eval)(`(${window.__checksWatchPages})`)())
    try { await travel(bottom, 5000); await sleep(300); await travel(top, 5000); await sleep(500) } finally { await page.evaluate(() => { window.__checksPages.on = false }) }
    return judgePages(await page.evaluate(() => window.__checksPages.seen), { expect: BEDS.length })
  })
  await step('a “not equal” sign keeps its slash', async () => {
    await read(PAPER, 'Unlike beds')
    const signs = await page.evaluate(() => [...document.querySelectorAll('.tl-canvas .svg-page-content text, .tl-canvas .svg-page-content tspan')]
      .filter(element => element.textContent.trim() === '=' && !element.querySelector('tspan'))
      .map(element => { const { x, y, width, height } = element.getBoundingClientRect(); return { x, y, width, height } })
      .filter(box => box.y > 0 && box.y + box.height < innerHeight).sort((a, b) => a.y - b.y))
    if (signs.length !== 2) throw new Error(`expected the two signs on screen and found ${signs.length}`)
    const ink = async box => page.evaluate(async data => {
      const picture = await createImageBitmap(new Blob([Uint8Array.from(atob(data), letter => letter.charCodeAt(0))]))
      const canvas = new OffscreenCanvas(picture.width, picture.height).getContext('2d')
      canvas.drawImage(picture, 0, 0)
      const { data: dots } = canvas.getImageData(0, 0, picture.width, picture.height)
      let paper = 0, dark = 0
      for (let i = 0; i < dots.length; i += 4) paper = Math.max(paper, dots[i])
      for (let i = 0; i < dots.length; i += 4) dark += paper - dots[i]
      return dark
    }, (await page.screenshot({ clip: box })).toString('base64'))
    const [unequal, equal] = [await ink(signs[0]), await ink(signs[1])]
    if (!equal) throw new Error('the plain equals sign has no ink, so there is nothing to compare with')
    return unequal > equal * 1.15 ? [] : [`“a ≠ b” is drawn like “a = b”: ${Math.round(unequal / equal * 100)}% of the ink of a plain equals sign`]
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
