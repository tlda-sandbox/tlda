// Marks stay on their text when the text moves.
//
// A highlight belongs to its words and goes where they go, onto another line
// too. Pen marks in the margin and sticky notes belong to a place down the
// page: they go up or down with their paragraph, and stay together.
import { createProject } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { changer } from './reading-holds-still.mjs'
import { SCREENS } from './reader.mjs'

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
const paragraphs = ({ above = '', lead = '', bucket = BUCKET, ladderLead = '' } = {}) => [
  'This is what is in the garden.', above,
  `${lead}By the gate there is a ${bucket} that nobody has moved since the spring, and the hose runs past it to the north bed.`,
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
}

export async function prepare({ copy, appDir, dir }) {
  const change = {}
  for (const [what, { project, file, write }] of Object.entries(DOCUMENTS)) {
    const files = { [file]: write() }
    await createProject(copy.origin, { name: project, title: `Marked: ${what}`, files: Object.entries(files) })
    change[what] = changer(copy, project, files)
  }
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  return { project: DOCUMENTS['a paper'].project, people, change, close: () => people.close() }
}

// Runs in the page: where some words are, on screen and on the canvas, one box
// for each line they are on.
function whereWords({ words, occurrence = 0 }) {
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

export async function run({ browser, browserOrigin: origin, change, screen, report, only = '' }) {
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

  for (const [what, { project, file, write }] of Object.entries(DOCUMENTS)) {
    let written = write()
    const put = async changes => {
      const next = write(changes)
      if (next !== written) await change[what]({ [file]: next }) // the same text again is no change, and builds nothing
      written = next
    }
    let page = null
    let edit = 0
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
        await put({})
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
    const kept = (before, wordsBefore, after, wordsAfter, allow = 8) => before.flatMap(was => {
      const now = after.find(mark => mark.name === was.name)
      if (!now) return [`${was.name} was gone`]
      const [x, y] = [now.left - was.left, (now.top - wordsAfter.top) - (was.top - wordsBefore.top)]
      return [...Math.abs(y) > allow ? [`${was.name} ended up ${Math.round(Math.abs(y))} px ${y > 0 ? 'below' : 'above'} where it was beside its text`] : [], ...was.type !== 'highlight' && Math.abs(x) > 2 ? [`${was.name} went ${Math.round(Math.abs(x))} px sideways`] : []]
    })
    const ABOVE = () => `Something new, number ${++edit}. ${TEXT.repeat(3)}`
    const markAll = async () => {
      await highlight(page, BUCKET); await twoMarginMarks(page, BUCKET); await note(page, BUCKET)
      // Back to the words: on a phone the margin fills the screen, and a page
      // that is out of sight isn't drawn.
      await backTo(page, BUCKET)
    }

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
