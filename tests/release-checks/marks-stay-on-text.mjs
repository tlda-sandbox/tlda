// Marks stay on their text when the text moves.
//
// A highlight belongs to its words and goes where they go, onto another line
// too, and so does a line drawn under or through words. Pen marks in the margin
// and sticky notes belong to a place down the page: they go up or down with
// their paragraph, and stay together.
import { createProject } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { changer } from './reading-holds-still.mjs'
import { findCanvas, penButtonTaps, SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'marks'
export const title = 'Marks stay on their text when it moves'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

const TEXT = 'The north bed dried out faster than the south one, so I moved the hose and checked it again after lunch. '
const BUCKET = 'cracked blue bucket'
const LADDER = 'long ladder'
/** The paragraphs, with what a step changes about them. */
const paragraphs = ({ above = '', lead = '', bucket = BUCKET, moved = 'moved', ladderLead = '' } = {}) => [
  'This is what is in the garden.', above,
  `${lead}By the gate there is a ${bucket} that nobody has ${moved} since the spring, and the hose runs past it to the north bed.`,
  `${ladderLead}The ${LADDER} leans on the shed, and when it rains somebody has to bring the ${LADDER} inside again before it gets dark.`,
].filter(Boolean)
const DOCUMENTS = {
  'a paper': {
    project: 'marked-paper', file: 'main.tex',
    write: ({ later = '', ...changes } = {}) => `\\documentclass{article}\\usepackage[letterpaper,margin=1in]{geometry}\\begin{document}\n${paragraphs(changes).join('\n\n')}\n\n\\newpage\n${TEXT.repeat(3)}\n\n${later}\n\\end{document}\n`,
  },
  notes: {
    project: 'marked-notes', file: 'main.md',
    write: ({ later = '', ...changes } = {}) => `# Garden notes\n\n${paragraphs(changes).join('\n\n')}\n\n${Array.from({ length: 8 }, () => TEXT.repeat(3)).join('\n\n')}\n\n${later}\n`,
  },
  'a deck': {
    project: 'marked-deck', file: 'deck.qmd',
    write: ({ above = '', before = [], later = '' } = {}) => `---\ntitle: "The garden"\nformat: revealjs\n---\n\n${before.map(number => `## Something first, number ${number}\n\nNothing much, number ${number}.\n\n`).join('')}## What is in the garden\n\nThe north bed dried out first.\n\n${above ? `${above}\n\n` : ''}By the gate there is a ${BUCKET}.\n\n- Squash\n- Beans\n\n## The shed\n\nThe ${LADDER} is in the shed. ${later}\n`,
  },
}

// A paper somebody has marked up all the way through: four paragraphs a page,
// each with a phrase of its own.
const LONG = { project: 'well-marked-paper', file: 'main.tex' }
const BUCKETS = ['amber', 'birch', 'cedar', 'dusty', 'empty', 'fern', 'green', 'heavy', 'ivory', 'jagged', 'khaki', 'lemon', 'maple', 'narrow', 'olive', 'plain', 'quiet', 'rusty', 'sandy', 'tall']
const phraseOf = name => `${name} bucket`
const longPaper = (added = '') => `\\documentclass{article}\\usepackage[letterpaper,margin=1in]{geometry}\\begin{document}\n${Array.from({ length: BUCKETS.length / 4 }, (_, sheet) => BUCKETS.slice(sheet * 4, sheet * 4 + 4).map((name, i) =>
  `${sheet === 2 && i === 2 ? `${added}\n\n` : ''}${TEXT}Next to the ${phraseOf(name)} there is a trowel. ${TEXT.repeat(1 + i % 2)}`).join('\n\n')).join('\n\n\\newpage\n')}\n\\end{document}\n`

// The same slides in a short deck and a long one. Release 1 made a stroke wait
// while every slide's words and formulas were read.
const DECKS = { short: ['short-deck', 3], long: ['long-deck', 70] }
const FORMULAS = Array.from({ length: 6 }, (_, i) => `$\\hat{\\mu}_{${i}}(x) = \\sum_{j=1}^{n} \\frac{K_h(x - X_j) Y_j}{\\sum_{k} K_h(x - X_k)} + \\int_0^{${i + 1}} \\sqrt{t^2 + ${i}}\\,dt$`)
// KaTeX's formulas are the ones the app has to take apart to read the words.
const deckOf = slides => `---\ntitle: "The garden"\nformat:\n  revealjs:\n    html-math-method: katex\n---\n\n${Array.from({ length: slides }, (_, n) => `## Bed ${n + 1}\n\n${FORMULAS.map((formula, i) => `- Row ${i + 1} grows as ${formula} by the end of June.`).join('\n')}\n`).join('\n')}`

// A project keeps its edits in order. Other documents can run on other workers.
export const parts = [
  { id: 'stroke', steps: 1 },
  { id: 'long', steps: 2 },
  { id: 'paper', document: 'a paper', steps: 16 },
  { id: 'notes', document: 'notes', steps: 16 },
  { id: 'deck', document: 'a deck', steps: 4 },
]

export function combineParts(rows) {
  const errors = []
  const seen = new Set()
  let finishedAt = -Infinity
  const result = { ...rows.find(Boolean), steps: [], pageErrors: [], notes: [], partDurationsMs: {}, durationMs: 0 }
  for (const [index, part] of parts.entries()) {
    const row = rows[index]
    if (!row) { errors.push('Missing ' + part.id); continue }
    if (row.error) errors.push(part.id + ' ' + row.error)
    if (row.steps.length !== part.steps) errors.push(part.id + ' ran ' + row.steps.length + ' of ' + part.steps + ' steps')
    for (const step of row.steps) {
      if (seen.has(step.name)) errors.push('Repeated ' + step.name)
      seen.add(step.name)
    }
    result.steps.push(...row.steps)
    result.pageErrors.push(...row.pageErrors)
    result.notes.push(...row.notes)
    if (row.startedAt < result.startedAt) result.startedAt = row.startedAt
    finishedAt = Math.max(finishedAt, Date.parse(row.startedAt) + row.durationMs)
    result.partDurationsMs[part.id] = row.durationMs
  }
  if (result.startedAt) result.durationMs = finishedAt - Date.parse(result.startedAt)
  if (errors.length) result.error = errors.join('\n')
  return result
}

export async function prepare({ copy, appDir, dir, part }) {
  const change = {}
  if (!part || part.id === 'stroke') {
    for (const [name, slides] of Object.values(DECKS)) await createProject(copy.origin, { name, title: `A deck of ${slides} slides`, files: [['deck.qmd', deckOf(slides)]] })
  }
  if (!part || part.id === 'long') {
    const files = { [LONG.file]: longPaper() }
    await createProject(copy.origin, { name: LONG.project, title: 'A well-marked paper', files: Object.entries(files) })
    change.long = changer(copy, LONG.project, files)
  }
  for (const [what, { project, file, write }] of Object.entries(DOCUMENTS)) {
    if (part && part.document !== what) continue
    const files = { [file]: write() }
    await createProject(copy.origin, { name: project, title: `Marked: ${what}`, files: Object.entries(files) })
    change[what] = changer(copy, project, files)
  }
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  const project = part?.id === 'long' ? LONG.project : part?.id === 'stroke' ? DECKS.short[0] : DOCUMENTS[part?.document || 'a paper'].project
  return { part, project, people, change, close: () => people.close() }
}

// Runs in the page: where some words are, on screen and on the canvas, one box
// for each line they are on.
export function whereWords({ words, occurrence = 0 }) {
  const editor = window.__tldraw_editor__
  const wanted = words.replace(/\s+/g, '')
  const letters = []
  const sheets = [...document.querySelectorAll('.tl-canvas .svg-page-content > svg')]
  for (const text of document.querySelectorAll('.tl-canvas .svg-page-content text')) {
    if (text.closest('.fleet-shape, .annotation-viewer')) continue
    const place = text.getScreenCTM(), string = text.textContent
    for (let i = 0; i < Math.min(string.length, text.getNumberOfChars()); i++) {
      if (!string[i].trim()) continue
      let box, baseline
      try { box = text.getExtentOfChar(i); baseline = text.getStartPositionOfChar(i).y } catch { continue }
      const a = new DOMPoint(box.x, box.y).matrixTransform(place), b = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(place)
      letters.push({ letter: string[i], left: a.x, right: b.x, top: a.y, bottom: b.y, page: sheets.indexOf(text.ownerSVGElement), baseline })
    }
  }
  if (letters.length) letters.sort((a, b) => a.page - b.page || (Math.abs(a.baseline - b.baseline) > 3 ? a.baseline - b.baseline : a.left - b.left))
  else for (const frame of document.querySelectorAll('.tl-canvas iframe')) {
    if (frame.closest('.fleet-shape, .annotation-viewer') || !frame.contentDocument?.body) continue
    const outer = frame.getBoundingClientRect(), scale = outer.width / frame.offsetWidth
    const walker = frame.contentDocument.createTreeWalker(frame.contentDocument.body, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (node.parentElement.closest('script, style')) continue
      for (let i = 0; i < node.data.length; i++) {
        if (!node.data[i].trim()) continue
        const range = frame.contentDocument.createRange(); range.setStart(node, i); range.setEnd(node, i + 1)
        const box = range.getBoundingClientRect()
        if (box.width) letters.push({ letter: node.data[i], left: outer.left + box.left * scale, right: outer.left + box.right * scale, top: outer.top + box.top * scale, bottom: outer.top + box.bottom * scale })
      }
    }
  }
  const all = letters.map(item => item.letter).join('')
  let at = -1
  for (let i = 0; i <= occurrence; i++) { at = all.indexOf(wanted, at + 1); if (at < 0) return null }
  const lines = []
  for (const item of letters.slice(at, at + wanted.length)) {
    const line = lines.at(-1)
    if (line && item.left > line.left && Math.abs(item.bottom - line.bottom) < (line.bottom - line.top) * 0.6) Object.assign(line, { right: Math.max(line.right, item.right), top: Math.min(line.top, item.top), bottom: Math.max(line.bottom, item.bottom) })
    else lines.push({ left: item.left, right: item.right, top: item.top, bottom: item.bottom })
  }
  const onCanvas = ({ left, right, top, bottom }) => { const a = editor.screenToPage({ x: left, y: top }), b = editor.screenToPage({ x: right, y: bottom }); return { left: a.x, top: a.y, right: b.x, bottom: b.y } }
  const canvas = lines.map(onCanvas)
  return { lines: canvas, left: Math.min(...canvas.map(l => l.left)), right: Math.max(...canvas.map(l => l.right)), top: Math.min(...canvas.map(l => l.top)), bottom: Math.max(...canvas.map(l => l.bottom)) }
}

// Runs in the page: every mark, where it is on the canvas.
function whereMarks() {
  const editor = window.__tldraw_editor__
  return editor.getCurrentPageShapes().filter(shape => ['highlight', 'draw', 'math-note'].includes(shape.type)).map(shape => {
    const box = editor.getShapePageBounds(shape.id)
    return { id: shape.id, type: shape.type, name: shape.meta?.checksName ?? null, left: box.minX, right: box.maxX, top: box.minY, bottom: box.maxY, tied: !!(shape.meta?.sourceLines?.length || shape.meta?.sourceAnchor?.anchored || shape.meta?.sourceAnchor?.line) }
  })
}

// Runs in the page: the strokes a mark is painted with, as boxes on the canvas,
// without the width of the pen.
function whereInk(name) {
  const editor = window.__tldraw_editor__
  const mark = editor.getCurrentPageShapes().find(shape => shape.meta?.checksName === name)
  const wide = { s: 2, m: 3.5, l: 5, xl: 10 }[mark.props.size] + 1
  const painted = [...document.querySelectorAll(`.tl-canvas .tl-shape[data-shape-id="${mark.id}"]:not(.tl-shape-background) path`)].map(path => path.getBoundingClientRect()).filter(box => box.width > 1)
  return painted.map(box => { const a = editor.screenToPage({ x: box.left, y: box.top }), b = editor.screenToPage({ x: box.right, y: box.bottom }); return { left: a.x + wide / 2, right: b.x - wide / 2, top: a.y + wide / 2, bottom: b.y - wide / 2 } }).sort((a, b) => a.top - b.top)
}

export async function run({ browser, browserOrigin: origin, change, part, screen, report, only = '' }) {
  const { context: contextOptions } = SCREENS[screen]
  const pageErrors = []
  const open = async (project, name = 'reader') => {
    const context = await browser.newContext(contextOptions)
    await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
    await page.goto(`${origin}/?project=${project}&name=${name}`)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    await sleep(3000)
    return page
  }
  const words = (page, words, occurrence = 0) => page.evaluate(whereWords, { words, occurrence })
  const marks = page => page.evaluate(whereMarks)
  const { width, height } = contextOptions.viewport
  /** Zooms to actual size with a place on the canvas in the middle of the screen, and says where that is. */
  const bring = async (page, { x, y }) => {
    await page.evaluate(({ x, y, width, height }) => { window.__tldraw_editor__.setCamera({ x: width / 2 - x, y: height / 2 - y, z: 1 }) }, { x, y, width, height })
    await sleep(400)
    return page.evaluate(({ x, y }) => { const at = window.__tldraw_editor__.pageToScreen({ x, y }); return { x: at.x, y: at.y } }, { x, y })
  }
  /** Draws from one canvas point to another with a tool, and names the new mark. */
  const draw = async (page, tool, name, from, to) => {
    const before = new Set((await marks(page)).map(mark => mark.id))
    const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }
    const at = await bring(page, middle)
    const shift = point => ({ x: at.x + point.x - middle.x, y: at.y + point.y - middle.y })
    const [start, end] = [shift(from), shift(to)]
    await page.evaluate(tool => { window.__tldraw_editor__.setCurrentTool(tool) }, tool)
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    for (let part = 1; part <= 12; part++) { await page.mouse.move(start.x + (end.x - start.x) * part / 12, start.y + (end.y - start.y) * part / 12); await sleep(15) }
    await page.mouse.up()
    if (tool === 'math-note') { await sleep(500); await page.keyboard.type('Move this?'); await page.keyboard.press('Escape') }
    const made = await until(async () => (await marks(page)).find(mark => !before.has(mark.id) && mark.tied), 6000)
    await page.evaluate(() => { window.__tldraw_editor__.setCurrentTool('select') })
    if (!made) throw new Error(`${name} was ${(await marks(page)).some(mark => !before.has(mark.id)) ? 'drawn but not tied to the text' : 'not drawn'}`)
    await page.evaluate(({ id, name }) => { const editor = window.__tldraw_editor__, shape = editor.getShape(id); editor.updateShape({ id, type: shape.type, meta: { ...shape.meta, checksName: name } }) }, { id: made.id, name })
    await page.keyboard.press('Escape')
    await sleep(300)
  }
  const highlight = async (page, phrase, occurrence = 0) => {
    const at = await words(page, phrase, occurrence), y = (at.top + at.bottom) / 2
    if (at.lines.length > 1) throw new Error(`“${phrase}” was on two lines to begin with`)
    await draw(page, 'highlight', 'the highlight', { x: at.left + 2, y }, { x: at.right - 2, y })
    const made = (await marks(page)).find(mark => mark.name === 'the highlight')
    if (on(made, at)) throw new Error(`the highlight did not start out on its words: ${on(made, at)}`)
  }
  /** What is wrong with where a highlight is, or null if it is on the words. */
  const on = (mark, at) => {
    const [across, down] = [Math.max(Math.abs(mark.left - at.left), Math.abs(mark.right - at.right)), Math.abs((mark.top + mark.bottom) / 2 - (at.top + at.bottom) / 2)]
    if (down > 8) return `it was ${Math.round(down)} px ${mark.top + mark.bottom > at.top + at.bottom ? 'below' : 'above'} its words`
    return across > 22 ? `it was ${Math.round(across)} px to the side of its words, or the wrong length` : null
  }
  // Just off the right of the page, level with the words.
  const inMargin = async (page, phrase) => {
    const at = await words(page, phrase) ?? last
    last = at
    // Notes are on the canvas twice, so beside the copy these words are in.
    const right = await page.evaluate(at => {
      const editor = window.__tldraw_editor__
      return editor.getCurrentPageShapes().filter(item => ['svg-page', 'html-page'].includes(item.type)).map(item => editor.getShapePageBounds(item.id))
        .find(box => box.minX <= at.left && box.maxX >= at.right && box.minY <= at.top && box.maxY >= at.bottom).maxX
    }, at)
    return { x: right + 30, y: (at.top + at.bottom) / 2 }
  }
  let last = null
  const backTo = async (page, phrase) => {
    const at = await words(page, phrase) ?? last
    await bring(page, { x: at.left + 60, y: at.top })
    if (!await until(() => words(page, phrase))) throw new Error(`“${phrase}” was not on the page`)
  }
  const twoMarginMarks = async (page, phrase) => {
    const { x, y } = await inMargin(page, phrase)
    await draw(page, 'draw', 'the first margin mark', { x, y }, { x: x + 40, y })
    await draw(page, 'draw', 'the second margin mark', { x: x + 5, y: y + 14 }, { x: x + 45, y: y + 14 })
  }
  const note = async (page, phrase) => {
    const { x, y } = await inMargin(page, phrase)
    await draw(page, 'math-note', 'the sticky note', { x: x + 180, y }, { x: x + 180, y })
  }

  const atOnce = 'a pen stroke starts as quickly on a deck of 70 slides as on one of 3'
  if ((!part || part.id === 'stroke') && atOnce.includes(only)) {
    const outcome = { name: atOnce, places: [] }
    let page
    const took = {}
    try {
      for (const [which, [project, slides]] of Object.entries(DECKS)) {
        page = await open(project)
        if (!await until(() => page.evaluate(slides => [...document.querySelectorAll('iframe')].some(frame => (frame.contentDocument?.querySelectorAll('.scroll-page').length ?? 0) >= slides), slides), 60_000)) throw new Error(`the deck of ${slides} slides never finished opening`)
        if (!await until(() => page.evaluate(least => [...document.querySelectorAll('iframe')].some(frame => (frame.contentDocument?.querySelectorAll('.katex').length ?? 0) >= least), slides * FORMULAS.length), 60_000)) throw new Error(`the formulas on the deck of ${slides} slides were never drawn, so this proves nothing`)
        await sleep(3000)
        await page.evaluate(() => {
          window.__tldraw_editor__.setCurrentTool('draw')
          let last = performance.now(); window.__checksFrames = []
          const frame = () => { const now = performance.now(); window.__checksFrames.push(now - last); last = now; requestAnimationFrame(frame) }
          requestAnimationFrame(frame)
        })
        const freezes = []
        for (let stroke = 0; stroke < 7; stroke++) {
          const x = width * 0.4 + stroke * 12, y = height * 0.5
          await page.mouse.move(x, y); await sleep(400)
          const before = (await marks(page)).length
          await page.evaluate(() => { window.__checksFrames.length = 0 })
          await page.mouse.down(); for (let part = 1; part <= 6; part++) { await page.mouse.move(x + part * 5, y + part * 4); await sleep(16) }
          await sleep(250)
          freezes.push(await page.evaluate(() => Math.max(...window.__checksFrames)))
          await page.mouse.up(); await sleep(300)
          if ((await marks(page)).length <= before) throw new Error(`stroke ${stroke + 1} on the deck of ${slides} slides was not drawn`)
        }
        took[which] = Math.round(freezes.sort((a, b) => a - b)[3])
        await page.context().close()
      }
      // Against the short deck as well as the clock, because this machine is shared.
      // Good versions were up to 21 ms slower than the short deck on a laptop, and 77
      // on the others. The slow one was at least 114 and 175.
      const problems = took.long > took.short + (screen === 'laptop' ? 65 : 140) ? [`the page stopped for ${took.long} ms as a stroke began, and for ${took.short} ms on the short deck`] : []
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok && page) await report.evidence(atOnce, { page }, took)
    report.note(`longest stop as a stroke began: ${JSON.stringify(took)} ms`)
    report.step(outcome)
    if (page) await page.context().close().catch(() => {})
  }

  const oneTap = 'one tap on the round pen button takes up the highlighter'
  if ((!part || part.id === 'long') && oneTap.includes(only)) {
    const outcome = { name: oneTap, places: [] }
    let page
    try {
      page = await open(LONG.project)
      await page.evaluate(findCanvas)
      const problems = await penButtonTaps(page, !!contextOptions.hasTouch)
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok && page) await report.evidence(oneTap, { page }, null)
    report.step(outcome)
    if (page) await page.context().close().catch(() => {})
  }

  const manyMarks = 'in a paper marked all the way through, only the marks whose text moved go anywhere'
  if ((!part || part.id === 'long') && manyMarks.includes(only)) {
    const outcome = { name: manyMarks, places: [] }
    let page
    try {
      page = await open(LONG.project)
      /** Brings a phrase's page into view, so that its words are drawn, and says where they are. */
      const find = async name => {
        await page.evaluate(sheet => {
          const editor = window.__tldraw_editor__
          const shape = editor.getCurrentPageShapes().find(item => item.type === 'svg-page' && item.props.pageIndex === sheet)
          const box = editor.getShapePageBounds(shape.id)
          editor.setCamera({ x: 20 - box.minX, y: 40 - box.minY, z: 1 })
        }, Math.floor(BUCKETS.indexOf(name) / 4))
        const at = await until(() => words(page, phraseOf(name)))
        if (!at) throw new Error(`“${phraseOf(name)}” was not on its page`)
        return at
      }
      for (const [i, name] of BUCKETS.entries()) {
        const at = await find(name), y = (at.top + at.bottom) / 2
        await draw(page, 'highlight', `the highlight on “${phraseOf(name)}”`, { x: at.left + 2, y }, { x: at.right - 2, y })
        if (i % 3 === 0) await draw(page, 'draw', `the margin mark beside “${phraseOf(name)}”`, { x: 830, y }, { x: 870, y })
        await sleep(i % 3 === 0 ? 5200 : 0) // marks made within five seconds count as one group
      }
      const look = async () => { const found = new Map(); for (const name of BUCKETS) found.set(name, await find(name)); return { found, marks: await marks(page) } }
      const compare = (before, after, when) => before.marks.flatMap(was => {
        const name = BUCKETS.find(name => was.name.includes(phraseOf(name)))
        const now = after.marks.find(mark => mark.name === was.name)
        if (!now) return [`${when}, ${was.name} was gone`]
        const moved = after.found.get(name).top - before.found.get(name).top
        const [x, y] = [now.left - was.left, now.top - was.top - moved]
        const far = Math.max(Math.abs(x), Math.abs(y))
        return far > (Math.abs(moved) > 1 ? 8 : 1.5) ? [`${when}, ${was.name} ended up ${Math.round(far)} px from its place${Math.abs(moved) > 1 ? '' : ', though its text had not moved'}`] : []
      })
      const before = await look()
      const problems = []
      await page.reload(); await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 }); await sleep(5000)
      problems.push(...compare(before, await look(), 'after opening it again'))
      await change.long({ [LONG.file]: longPaper(`Something new halfway through. ${TEXT.repeat(2)}`) })
      await sleep(5000)
      const after = await look()
      const went = BUCKETS.filter(name => Math.abs(after.found.get(name).top - before.found.get(name).top) > 1).length
      if (!went || went === BUCKETS.length) throw new Error(`${went} of the ${BUCKETS.length} phrases moved, so this proves nothing`)
      problems.push(...compare(before, after, 'after an edit halfway through'))
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok && page) await report.evidence(manyMarks, { page }, await marks(page).catch(() => null))
    report.step(outcome)
    if (page) await page.context().close()
  }

  for (const [what, { project, file, write }] of Object.entries(DOCUMENTS)) {
    if (part && part.document !== what) continue
    let written = write()
    const put = async changes => {
      const next = write(changes)
      if (next !== written) await change[what]({ [file]: next }) // the same text again is no change, and builds nothing
      written = next
    }
    let page = null
    let edit = 0
    // A deck only gains slides here. The app refuses to lose one that may have
    // been presented, unless its author asks, so there is no going back between steps.
    let deck = {}
    /** Waits until this window shows an edit, by words the edit brought in or took away. */
    const arrives = async (page, phrase, gone = false) => {
      if (!await until(async () => !!await words(page, phrase) !== gone, 20_000)) throw new Error('the change never showed up on the page')
      await sleep(3000)
    }
    const step = async (name, body) => {
      const full = `${name}, in ${what}`
      if (!full.includes(only)) return
      const outcome = { name: full, places: [] }
      try {
        await put(what === 'a deck' ? deck : {})
        page ??= await open(project)
        await page.evaluate(() => { const editor = window.__tldraw_editor__; editor.deleteShapes(editor.getCurrentPageShapes().filter(shape => ['highlight', 'draw', 'math-note'].includes(shape.type)).map(shape => shape.id)) })
        await sleep(2500)
        const problems = await body()
        outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
      } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
      outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
      if (!outcome.ok && page) await report.evidence(full, { page }, { marks: await marks(page).catch(() => null), bucket: await words(page, BUCKET).catch(() => null) })
      report.step(outcome)
      if (!outcome.ok && page) { await page.context().close(); page = null }
    }
    /** How each mark's place beside the words changed. */
    const kept = (before, wordsBefore, after, wordsAfter, allow = 8, slides = false) => before.flatMap(was => {
      const now = after.find(mark => mark.name === was.name)
      if (!now) return [`${was.name} was gone`]
      const [x, y] = [now.left - was.left - (slides ? wordsAfter.left - wordsBefore.left : 0), (now.top - wordsAfter.top) - (was.top - wordsBefore.top)]
      return [...Math.abs(y) > allow ? [`${was.name} ended up ${Math.round(Math.abs(y))} px ${y > 0 ? 'below' : 'above'} where it was beside its text`] : [], ...was.type !== 'highlight' && Math.abs(x) > 2 ? [`${was.name} went ${Math.round(Math.abs(x))} px sideways`] : []]
    })
    const ABOVE = () => `Something new, number ${++edit}. ${TEXT.repeat(3)}`
    const markAll = async () => {
      await highlight(page, BUCKET); await twoMarginMarks(page, BUCKET); await note(page, BUCKET)
      // Back to the words: on a phone the margin fills the screen, and a page
      // that is out of sight isn't drawn.
      await backTo(page, BUCKET)
    }

    if (what === 'a deck') {
      /** The slide some words are on: its box on the canvas. */
      const slideOf = at => page.evaluate(at => {
        const editor = window.__tldraw_editor__
        for (const frame of document.querySelectorAll('.tl-canvas iframe')) {
          if (frame.closest('.fleet-shape, .annotation-viewer')) continue
          const outer = frame.getBoundingClientRect(), scale = outer.width / frame.offsetWidth
          for (const slide of frame.contentDocument?.querySelectorAll('.scroll-page') ?? []) {
            const box = slide.getBoundingClientRect()
            const a = editor.screenToPage({ x: outer.left + box.left * scale, y: outer.top + box.top * scale }), b = editor.screenToPage({ x: outer.left + box.right * scale, y: outer.top + box.bottom * scale })
            if (a.x <= at.left && b.x >= at.right) return { left: a.x, right: b.x, top: a.y, bottom: b.y }
          }
        }
        return null
      }, at)
      const markSlide = async ({ blank = true } = {}) => {
        await highlight(page, BUCKET)
        const at = await words(page, BUCKET), slide = await slideOf(at), y = (at.top + at.bottom) / 2
        await draw(page, 'draw', 'the pen mark beside the slide', { x: slide.right + 60, y }, { x: slide.right + 110, y: y + 4 })
        await sleep(5200) // marks made within five seconds count as one group
        if (blank) await draw(page, 'draw', 'the pen mark in the slide’s blank space', { x: slide.right - 220, y: slide.bottom - 90 }, { x: slide.right - 150, y: slide.bottom - 80 })
        await draw(page, 'math-note', 'the sticky note', { x: slide.right + 180, y: y + 80 }, { x: slide.right + 180, y: y + 80 })
        await backTo(page, BUCKET)
      }
      const throughChange = async (changes, phrase, { blank = true, closed = false } = {}) => {
        await markSlide({ blank })
        const [before, at] = [await marks(page), await words(page, BUCKET)]
        if (closed) { await sleep(1500); await page.context().close(); page = null }
        deck = { ...deck, ...changes }
        await put(deck)
        page ??= await open(project)
        await arrives(page, phrase)
        const now = await words(page, BUCKET)
        if (Math.hypot(now.left - at.left, now.top - at.top) < 20) throw new Error('the words did not move, so this proves nothing')
        return kept(before, at, await marks(page), now, 8, true)
      }
      // A pen mark in a slide's blank space belongs to the slide and not to a line on it.
      await step('marks go with their text when something is added above it on the slide', () => throughChange({ above: 'We watered it twice in June.' }, 'We watered it twice', { blank: false }))
      await step('marks go with their slide when one is added before it', () => throughChange({ before: [++edit, ...deck.before ?? []] }, `Nothing much, number ${edit}.`))
      await step('marks go with their slide when one is added before it and nobody has it open', () => throughChange({ before: [++edit, ...deck.before ?? []] }, `Nothing much, number ${edit}.`, { closed: true }))
      await step('marks stay where they are when another slide changes', async () => {
        await markSlide()
        const before = await marks(page)
        deck = { ...deck, later: `Edit ${++edit} is here.` }
        await put(deck); await arrives(page, `Edit ${edit} is here.`)
        const after = await marks(page)
        return before.flatMap(was => { const now = after.find(mark => mark.name === was.name); const far = now && Math.max(Math.abs(now.left - was.left), Math.abs(now.top - was.top)); return !now ? [`${was.name} was gone`] : far > 1.5 ? [`${was.name} moved ${Math.round(far)} px`] : [] })
      })
      if (page) await page.context().close()
      continue
    }

    await step('marks stay on their text while you scroll and zoom', async () => {
      await highlight(page, BUCKET); await twoMarginMarks(page, BUCKET); await backTo(page, BUCKET)
      const seen = await page.evaluate(async ({ whereWords, words, width, height }) => {
        const find = (0, eval)(`(${whereWords})`), editor = window.__tldraw_editor__
        const drawn = () => editor.getCurrentPageShapes().filter(shape => ['highlight', 'draw'].includes(shape.type)).map(shape => {
          // What is painted, not where the app says it is.
          const box = document.querySelector(`.tl-canvas [data-shape-id="${shape.id}"] svg`)?.getBoundingClientRect() ?? document.querySelector(`.tl-canvas [data-shape-id="${shape.id}"]`)?.getBoundingClientRect()
          return { name: shape.meta?.checksName, x: box?.x ?? null, y: box?.y ?? null }
        })
        const frames = []
        const look = () => {
          const at = find({ words })
          if (!at) return
          const { x, y } = editor.pageToScreen({ x: at.left, y: at.top }), z = editor.getZoomLevel()
          frames.push({ z, marks: drawn().map(mark => ({ name: mark.name, x: mark.x === null ? null : (mark.x - x) / z, y: mark.y === null ? null : (mark.y - y) / z })) })
        }
        const paint = () => new Promise(done => requestAnimationFrame(() => setTimeout(done)))
        const start = editor.getCamera()
        // To begin with, at half size: the words and their margin fit on any screen.
        const first = find({ words })
        editor.setCamera({ x: 20 - first.left, y: height - first.top, z: 0.5 }); await new Promise(done => setTimeout(done, 800)); look()
        editor.setCamera(start); await new Promise(done => setTimeout(done, 800))
        const middle = { x: width / 2, y: height / 2 }
        for (let i = 1; i <= 60; i++) { // down and back, then in to double size and out to half
          const turn = i <= 30 ? i / 30 : (60 - i) / 30
          editor.setCamera({ x: start.x - 20 * turn, y: start.y - 120 * turn, z: start.z }); await paint(); look()
        }
        for (let i = 1; i <= 90; i++) {
          const z = i <= 30 ? 1 + i / 30 : i <= 75 ? 2 - 1.5 * (i - 30) / 45 : 0.5 + 0.5 * (i - 75) / 15
          editor.setCamera({ x: start.x + middle.x / z - middle.x, y: start.y + middle.y / z - middle.y, z }); await paint(); look()
        }
        for (let i = 0; i < 40; i++) { // around half size, where a phone has room for the margin too
          const z = 0.45 + 0.08 * (1 - Math.cos(i / 40 * 4 * Math.PI)) / 2
          editor.setCamera({ x: 10 / z - first.left, y: height / 2 / z - first.top, z }); await paint(); look()
        }
        return frames
      }, { whereWords: whereWords.toString(), words: BUCKET, width, height })
      if (seen.length < 100) throw new Error(`the words were only on screen in ${seen.length} frames`)
      if (seen[0].marks.length !== 3 || seen[0].marks.some(mark => mark.x == null)) throw new Error(`expected three marks on screen and watched ${JSON.stringify(seen[0].marks)}`)
      return seen[0].marks.flatMap(first => {
        // Zoomed in, the margin goes off a small screen, and what is out of sight isn't drawn.
        const drawn = seen.flatMap(({ z, marks }) => { const now = marks.find(mark => mark.name === first.name); return Number.isFinite(now?.x) ? [{ z, far: Math.hypot(now.x - first.x, now.y - first.y) }] : [] })
        if (drawn.filter(({ z }) => Math.abs(z - 1) > 0.05).length < 20) return [`${first.name} was hardly ever drawn while zooming`]
        const far = Math.max(...drawn.map(item => item.far))
        return far > 3 ? [`${first.name} came ${Math.round(far)} px away from its place`] : []
      })
    })
    await step('marks go with their text when something is added above it', async () => {
      await markAll()
      const [before, at] = [await marks(page), await words(page, BUCKET)]
      await put({ above: ABOVE() }); await arrives(page, `Something new, number ${edit}.`)
      const now = await words(page, BUCKET)
      if (now.top - at.top < 20) throw new Error('the text did not move, so this proves nothing')
      return kept(before, at, await marks(page), now)
    })
    await step('marks stay where they are when something further on changes', async () => {
      await markAll()
      const before = await marks(page)
      await put({ later: `Edit ${++edit} is here, further on.` }); await sleep(6000)
      const after = await marks(page)
      return before.flatMap(was => { const now = after.find(mark => mark.name === was.name); const far = now && Math.max(Math.abs(now.left - was.left), Math.abs(now.top - was.top)); return !now ? [`${was.name} was gone`] : far > 1.5 ? [`${was.name} moved ${Math.round(far)} px`] : [] })
    })
    await step('a highlight breaks over two lines where its words do', async () => {
      await highlight(page, BUCKET)
      const LEAD = 'After a good deal of thought about where everything in the garden really ought to go in the end, I looked again. '
      let at = null
      for (let length = 6; length <= LEAD.length && !(at?.lines.length > 1); length += 6) {
        await put({ lead: `Edit ${++edit}. ${LEAD.slice(0, length).trim()} ` }); await arrives(page, `Edit ${edit}.`)
        at = await words(page, BUCKET)
      }
      if (!(at?.lines.length > 1)) throw new Error('the words never broke over two lines, so this proves nothing')
      await bring(page, { x: (at.left + at.right) / 2, y: at.top }); await sleep(800)
      const lines = (await words(page, BUCKET)).lines
      // What is painted: one piece of ink for each line the words are on.
      const ink = await page.evaluate(() => {
        const canvas = window.__tldraw_editor__, mark = canvas.getCurrentPageShapes().find(shape => shape.meta?.checksName === 'the highlight')
        const boxes = [...document.querySelectorAll(`.tl-canvas .tl-shape[data-shape-id="${mark.id}"]:not(.tl-shape-background) path`)].map(path => path.getBoundingClientRect()).filter(box => box.width > 1)
        return boxes.map(box => { const from = canvas.screenToPage({ x: box.left, y: box.top }), to = canvas.screenToPage({ x: box.right, y: box.bottom }); return { left: from.x, right: to.x, top: from.y, bottom: to.y } }).sort((a, b) => a.top - b.top)
      })
      if (ink.length !== lines.length) return [`it was painted in ${ink.length} piece${ink.length === 1 ? '' : 's'}, with its words on ${lines.length} lines`]
      return lines.flatMap((line, i) => {
        const middle = (ink[i].top + ink[i].bottom) / 2, across = Math.max(Math.abs(ink[i].left - line.left), Math.abs(ink[i].right - line.right))
        return [...middle < line.top || middle > line.bottom ? [`its piece for line ${i + 1} was not on that line`] : [], ...across > 25 ? [`its piece for line ${i + 1} was ${Math.round(across)} px too long, too short or to the side`] : []]
      })
    })
    await step('a highlight follows its words onto another line', async () => {
      await highlight(page, BUCKET)
      const at = await words(page, BUCKET)
      const lead = 'After a good deal of thought about where everything in the garden really ought to go, I looked again. '
      await put({ lead }); await arrives(page, 'After a good deal of thought')
      const now = await words(page, BUCKET)
      if (Math.abs(now.top - at.top) < 8 && Math.abs(now.left - at.left) < 30) throw new Error('the words did not move, so this proves nothing')
      const problem = on((await marks(page)).find(mark => mark.name === 'the highlight'), now)
      return problem ? [problem] : []
    })
    /** Draws a line under some words, or through them. */
    const line = async (page, phrase, how) => {
      const at = await words(page, phrase), y = how === 'under' ? at.bottom - (at.bottom - at.top) * 0.05 : (at.top + at.bottom) / 2
      if (at.lines.length > 1) throw new Error(`“${phrase}” was on two lines to begin with`)
      await draw(page, 'draw', `the line ${how} “${phrase}”`, { x: at.left - 1, y }, { x: at.right + 1, y: y + 1 })
      await sleep(1500)
    }
    /** What is wrong with where a line is, or null if there is one under, or through, each line its words are on. */
    const lineOn = async (page, phrase, how) => {
      const now = await words(page, phrase)
      // What is off the screen isn't drawn, and on a phone the words can go that far.
      await bring(page, { x: (now.left + now.right) / 2, y: now.top })
      const at = await words(page, phrase), ink = await page.evaluate(whereInk, `the line ${how} “${phrase}”`)
      const name = `the line ${how} “${phrase}”`
      if (ink.length !== at.lines.length) return `${name} was in ${ink.length} piece(s), with its words on ${at.lines.length} line(s)`
      for (const [i, { left, right, top, bottom }] of at.lines.entries()) {
        const across = Math.max(Math.abs(ink[i].left - left), Math.abs(ink[i].right - right)), y = ((ink[i].top + ink[i].bottom) / 2 - top) / (bottom - top)
        if (across > 14) return `${name} was ${Math.round(across)} px to the side of its words, or the wrong length`
        if (ink[i].bottom - ink[i].top > 8 || (how === 'under' ? y < 0.8 || y > 1.2 : y < 0.3 || y > 0.7)) return `${name} was not ${how} its words`
      }
      return null
    }
    const LINES = [[BUCKET, 'under'], [LADDER, 'through']]
    const bothLines = async page => { const wrong = []; for (const [phrase, how] of LINES) wrong.push(await lineOn(page, phrase, how)); return wrong.filter(Boolean) }
    const LEAD = 'After a good deal of thought about where everything in the garden really ought to go in the end, I looked again. '
    await step('lines drawn under and through words follow them, and break where they do', async () => {
      for (const [phrase, how] of LINES) await line(page, phrase, how)
      await backTo(page, BUCKET)
      const start = await bothLines(page)
      if (start.length) throw new Error(`before any change, ${start.join('; ')}`)
      const problems = [], broken = new Set()
      for (let length = 12; length <= LEAD.length && broken.size < LINES.length; length += 9) {
        const lead = `Edit ${++edit}. ${LEAD.slice(0, length).trim()} `
        await put({ lead, ladderLead: lead }); await arrives(page, `Edit ${edit}.`)
        for (const [phrase] of LINES) if ((await words(page, phrase)).lines.length > 1) broken.add(phrase)
        problems.push(...(await bothLines(page)).map(problem => `with ${lead.length} letters added before them, ${problem}`))
      }
      if (!broken.size) throw new Error('the words never broke over two lines, so this proves only part')
      await put({}); await arrives(page, `Edit ${edit}.`, true)
      return [...problems, ...(await bothLines(page)).map(problem => `with the text as it was, ${problem}`)]
    })
    /** Draws a ring around some words. */
    const ring = async (page, phrase) => {
      const at = await words(page, phrase), name = `the ring around “${phrase}”`
      if (at.lines.length > 1) throw new Error(`“${phrase}” was on two lines to begin with`)
      const before = new Set((await marks(page)).map(mark => mark.id)), middle = { x: (at.left + at.right) / 2, y: (at.top + at.bottom) / 2 }
      const from = await bring(page, middle), zoom = await page.evaluate(() => window.__tldraw_editor__.getZoomLevel())
      const across = ((at.right - at.left) / 2 + 10) * zoom, down = ((at.bottom - at.top) / 2 + 3) * zoom
      const point = turn => [from.x - across * Math.cos(turn), from.y - down * Math.sin(turn)]
      await page.evaluate(() => { window.__tldraw_editor__.setCurrentTool('draw') })
      await page.mouse.move(...point(0)); await page.mouse.down()
      for (let part = 1; part <= 40; part++) { await page.mouse.move(...point(part * Math.PI / 20)); await sleep(12) }
      await page.mouse.up()
      const made = await until(async () => (await marks(page)).find(mark => !before.has(mark.id) && mark.tied), 6000)
      await page.evaluate(() => { window.__tldraw_editor__.setCurrentTool('select') })
      if (!made) throw new Error(`${name} was not drawn, or not tied to the text`)
      await page.evaluate(({ id, name }) => { const editor = window.__tldraw_editor__, shape = editor.getShape(id); editor.updateShape({ id, type: shape.type, meta: { ...shape.meta, checksName: name } }) }, { id: made.id, name })
      await sleep(1500)
    }
    /** What is wrong with where a ring is, or null if on each line its words are on it goes round them and nothing much else. */
    const ringOn = async (page, phrase) => {
      const now = await words(page, phrase), name = `the ring around “${phrase}”`
      await bring(page, { x: (now.left + now.right) / 2, y: now.top })
      const at = await words(page, phrase), ink = await page.evaluate(whereInk, name)
      for (const { left, right, top, bottom } of at.lines) {
        const here = ink.filter(piece => piece.left < right && piece.right > left && Math.abs((piece.top + piece.bottom) / 2 - (top + bottom) / 2) < bottom - top)
        if (!here.length) return `${name} was not around its words`
        const box = { left: Math.min(...here.map(i => i.left)), right: Math.max(...here.map(i => i.right)), top: Math.min(...here.map(i => i.top)), bottom: Math.max(...here.map(i => i.bottom)) }
        const across = Math.max(Math.abs(box.left - left), Math.abs(box.right - right))
        if (across > 24) return `${name} was ${Math.round(across)} px to the side of its words, or the wrong length`
        if (box.top > top + 2 || box.bottom < bottom - 2) return `${name} was not around its words`
      }
      return null
    }
    await step('a ring drawn around words goes with them, along the line and onto the next', async () => {
      await ring(page, BUCKET)
      await backTo(page, BUCKET)
      const start = await ringOn(page, BUCKET)
      if (start) throw new Error(`before any change, ${start}`)
      const problems = [], from = await words(page, BUCKET)
      let along = false, broken = false, below = false
      for (let length = 12; length <= LEAD.length && !(along && broken && below); length += 9) {
        const lead = `Edit ${++edit}. ${LEAD.slice(0, length).trim()} `
        await put({ lead }); await arrives(page, `Edit ${edit}.`)
        const now = await words(page, BUCKET)
        if (now.lines.length > 1) broken = true
        else if (now.top > from.top + 8) below = true
        else if (now.left > from.left + 20) along = true
        const problem = await ringOn(page, BUCKET)
        if (problem) problems.push(`with ${lead.length} letters added before them, ${problem}`)
      }
      if (!along || !below) throw new Error('the words never moved along the line and then to the next, so this proves only part')
      await put({}); await arrives(page, `Edit ${edit}.`, true)
      const problem = await ringOn(page, BUCKET)
      return [...problems, ...(problem ? [`with the text as it was, ${problem}`] : [])]
    })
    await step('a line drawn further on, on another page of a paper, follows its words', async () => {
      const phrase = 'striped umbrella', saying = `Edit ${++edit}. By the wall there is a ${phrase}.`
      await put({ later: saying })
      const place = what === 'a paper' ? await page.evaluate(() => { const editor = window.__tldraw_editor__, box = editor.getShapePageBounds(editor.getCurrentPageShapes().find(item => item.type === 'svg-page' && item.props.pageIndex === 1).id); return { x: box.midX, y: box.minY + 250 } })
        // Notes are on the canvas twice: go down the copy the other steps mark.
        : await page.evaluate(at => { const editor = window.__tldraw_editor__, box = editor.getCurrentPageShapes().filter(item => item.type === 'html-page').map(item => editor.getShapePageBounds(item.id)).find(box => box.minX <= at.left && box.maxX >= at.right); return { x: box.midX, y: box.maxY - 200 } }, await words(page, BUCKET))
      await bring(page, place)
      await arrives(page, phrase)
      await line(page, phrase, 'under')
      await put({ later: saying.replace('the wall', 'the old wall on the far side of the garden') }); await arrives(page, 'the old wall on the far side')
      return [await lineOn(page, phrase, 'under')].filter(Boolean)
    })
    await step('lines drawn under and through words follow them when nobody has it open, and once when two people do', async () => {
      for (const [phrase, how] of LINES) await line(page, phrase, how)
      await page.context().close(); page = null
      await put({ above: ABOVE(), lead: LEAD, ladderLead: LEAD })
      page = await open(project); await backTo(page, BUCKET); await arrives(page, `Something new, number ${edit}.`)
      const problems = await bothLines(page), other = await open(project, 'colleague')
      try {
        await backTo(other, BUCKET)
        await put({ lead: LEAD.slice(0, 60) }); await Promise.all([page, other].map(page => arrives(page, `Something new, number ${edit}.`, true)))
        return [...problems, ...await bothLines(page), ...(await bothLines(other)).map(problem => `for the other person, ${problem}`)]
      } finally { await other.context().close() }
    })
    await step('pen drawn over the text that is not a line under or through words stays where it is', async () => {
      const at = await words(page, BUCKET)
      await draw(page, 'draw', 'the slash', { x: at.left + 10, y: at.top - 25 }, { x: at.left + 50, y: at.bottom + 25 })
      const [before] = await marks(page)
      await put({ above: ABOVE() }); await backTo(page, BUCKET); await arrives(page, `Something new, number ${edit}.`)
      const [after] = await marks(page)
      return Math.hypot(after.left - before.left, after.top - before.top) > 1 ? ['it moved'] : []
    })
    await step('a highlight on the second of two identical phrases stays on the second', async () => {
      await highlight(page, LADDER, 1)
      await put({ ladderLead: 'One more thing to say about tools. ' }); await arrives(page, 'One more thing to say')
      const mark = (await marks(page)).find(mark => mark.name === 'the highlight')
      const problem = on(mark, await words(page, LADDER, 1))
      return problem ? [on(mark, await words(page, LADDER, 0)) ? problem : 'it went to the first one'] : []
    })
    await step('a sticky note you have moved stays where you put it beside its text', async () => {
      await note(page, BUCKET)
      const { left, top } = (await marks(page))[0]
      const from = await bring(page, { x: left + 100, y: top + 25 })
      await page.mouse.move(from.x, from.y); await page.mouse.down()
      for (let part = 1; part <= 15; part++) { await page.mouse.move(from.x + 3 * part, from.y + 4 * part); await sleep(20) }
      await page.mouse.up(); await sleep(1500)
      const before = await marks(page)
      if (Math.abs(before[0].top - top - 60) > 6) throw new Error(`dragging the note 60 px down took it ${Math.round(before[0].top - top)} px down and ${Math.round(before[0].left - left)} px across`)
      await backTo(page, BUCKET)
      const at = await words(page, BUCKET)
      await put({ above: ABOVE() }); await arrives(page, `Something new, number ${edit}.`)
      return kept(before, at, await marks(page), await words(page, BUCKET))
    })
    await step('a highlight is kept when its words are deleted', async () => {
      await highlight(page, BUCKET)
      await put({ bucket: 'gap' }); await arrives(page, BUCKET, true)
      return (await marks(page)).some(mark => mark.name === 'the highlight') ? [] : ['the highlight was gone']
    })
    await step('marks stay beside their paragraph when it is edited, and then moves', async () => {
      await markAll()
      const [before, at] = [await marks(page), await words(page, BUCKET)]
      const edited = { lead: 'As far as anybody can remember, ', moved: 'touched or even looked at' }
      await put(edited); await arrives(page, 'As far as anybody')
      await put({ ...edited, above: ABOVE() }); await arrives(page, `Something new, number ${edit}.`)
      const now = await words(page, BUCKET)
      if (now.top - at.top < 20) throw new Error('the text did not move, so this proves nothing')
      return kept(before, at, await marks(page), now)
    })
    await step('marks go with their text when nobody has it open', async () => {
      await markAll()
      const [before, at] = [await marks(page), await words(page, BUCKET)]
      await sleep(1500)
      await page.context().close(); page = null
      await put({ above: ABOVE() })
      page = await open(project)
      await bring(page, { x: at.left + 60, y: at.top })
      await arrives(page, `Something new, number ${edit}.`)
      return kept(before, at, await marks(page), await words(page, BUCKET))
    })
    await step('marks go with their text once when two people have it open', async () => {
      await markAll()
      const [before, at] = [await marks(page), await words(page, BUCKET)]
      const other = await open(project, 'colleague')
      try {
        if ((await marks(other)).length !== before.length) throw new Error('the other person did not see the marks')
        await bring(other, { x: at.left + 60, y: at.top })
        await put({ above: ABOVE() })
        await Promise.all([page, other].map(page => arrives(page, `Something new, number ${edit}.`)))
        const now = await words(page, BUCKET)
        return [...kept(before, at, await marks(page), now), ...kept(before, at, await marks(other), now).map(problem => `for the other person, ${problem}`)]
      } finally { await other.context().close() }
    })
    if (page) await page.context().close()
  }
  report.page([{ pageErrors, notes: [] }])
}
