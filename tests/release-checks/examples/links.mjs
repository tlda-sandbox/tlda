// Writes down what every kind of link in chat does. One message holds one of
// each; every link gets the same gesture, and its line says what changed on
// the page. It judges nothing: run it on two commits and compare.
//
//   node bin/release-checks.mjs <commit> --try tests/release-checks/examples/links.mjs \
//     --project tests/release-checks/examples/links-paper --root main.tex
//
// Each screen's results come back as <where>-<gesture>.txt.
import { execFileSync } from 'node:child_process'
import { cpSync } from 'node:fs'
import { join } from 'node:path'
// These sit beside the script on the check machine.
import { createDocument } from './app-copy.mjs'
import { dragInPage } from './chat-does-what-you-ask.mjs'
import { Reader, SCREENS } from './reader.mjs'

// What to try: where the chat is, and what is done to each link. `docview` is a
// project with a doc view open beside the chat. A click is a tap on iPad and iPhone.
const RUNS = {
  laptop: ['project:click', 'docview:click', 'index:click', 'project:eye', 'project:drag'],
  ipad: ['project:click', 'index:click', 'project:drag'],
  iphone: ['project:click', 'index:click'],
}
const LINK = '.chat-link, .ref-chip, .doc-link, .agent-nick, .file-line-ref'
const WORDS = 'Every kind of link'
const DOCVIEW = 'shape:checks-docview'
const NOTE = 'shape:proof-note'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Runs in the page: everything following a link could change, as flat text.
function look(docview) {
  const seen = element => element.getClientRects().length > 0
  const short = (text, length) => (text || '').replace(/\s+/g, ' ').trim().slice(0, length)
  const found = { address: location.pathname + location.search.replace(/[?&](pw=1|name=\w+)/g, '') + location.hash }
  const editor = window.__tldraw_editor__
  if (editor) {
    const camera = editor.getCamera()
    found.canvas = [camera.x, camera.y, camera.z].map(value => value.toFixed(1)).join(' ')
    for (const shape of editor.getCurrentPageShapes()) {
      found[`shape ${shape.id}`] = shape.type === 'fleet-chat' ? `chat ${JSON.stringify(shape.props.filter)}` : shape.type
      if (shape.id === docview) found['doc view'] = [shape.props.label, `page ${shape.props.page}`, shape.props.title].join(' | ')
    }
  }
  const field = [...document.querySelectorAll('textarea')].find(seen)
  found.conversation = `${[...document.querySelectorAll('[data-msg-id]')].filter(seen).length} messages, writing to "${short(field?.placeholder, 40)}"`
  for (const element of document.querySelectorAll('[class*="toast"], [class*="mode-picker"], [class*="popover"], [class*="hover-pane"], [class*="tex-outline"], [role="dialog"], [role="alert"]')) {
    const name = typeof element.className === 'string' ? element.className.split(' ')[0] : ''
    if (!name || !seen(element) || element.closest('.annotation-viewer') || element.parentElement.closest('[class*="toast"], [class*="tex-outline"]')) continue
    found[`over the page, ${name}`] = short(element.innerText, 110)
  }
  const viewer = [...document.querySelectorAll('.annotation-viewer')].filter(seen).at(-1)
  if (viewer) {
    let text = viewer.innerText
    try { text = viewer.querySelector('iframe').contentDocument.body.innerText || text } catch { /* no frame, or not ours to read */ }
    const buttons = [...viewer.querySelectorAll('button')].filter(seen).map(button => button.getAttribute('aria-label')).filter(Boolean)
    found.viewer = `${buttons.join(', ') || 'no buttons'}: "${short(text, 50)}"`
  }
  return found
}

// Ids, times and ports differ on every run, so they are left out.
const steady = text => text.replace(/shape:(?!proof-note|checks-)[\w-]+/g, 'shape:…').replace(/\b1\d{12}-/g, '').replace(/sources\/[0-9a-f-]{36}/g, 'sources/…')
  .replace(/127\.0\.0\.1:\d+/g, 'HOST').replace(/\d+:\d+(:\d+)? [AP]M/g, 'TIME').replace(/fleet:[0-9a-f]{4}-[0-9a-z]{6,}/g, 'TASK').replace(/([?&])(pw=1|name=\w+|token=[^&#]*|path=[^&#]*%2F(?:\d{13}-)?)/g, '$1')
const changes = (before, now) => [...new Set([...Object.keys(before), ...Object.keys(now)])].filter(key => before[key] !== now[key])
  .map(key => steady(before[key] === undefined ? `new ${key}: ${now[key]}` : now[key] === undefined ? `${key} is gone` : `${key}: ${before[key]} => ${now[key]}`))

/** What the page looks like once it has stopped changing. */
async function settled(page, first) {
  await sleep(first)
  let before
  for (let i = 0; i < 14; i++) {
    const now = await page.evaluate(look, DOCVIEW)
    if (before && !changes(before, now).length) return now
    before = now
    await sleep(350)
  }
  return before
}

/** Adds the example deck as a second project, for links that lead to one. */
async function linkDeck(copy, dir) {
  cpSync(join(import.meta.dirname, 'examples', 'deck'), dir, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: dir, env: copy.env })
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'First draft')
  copy.cli(['project', 'link', 'deck', 'deck.qmd'], dir)
  for (let i = 0; i < 240; i++) {
    const { buildStatus } = await (await fetch(`${copy.origin}/api/projects/deck`)).json()
    if (buildStatus === 'success') return
    if (buildStatus === 'failed' || buildStatus === 'error') break
    await sleep(1000)
  }
  throw new Error('The example deck did not build')
}

/** Sends the message, and returns each kind's name, its line, and how to find it there. */
async function sendLinks({ copy, people }) {
  const upload = async (name, body) => (await (await fetch(`${copy.origin}/api/upload`, { method: 'POST', headers: { 'x-filename': name }, body })).json()).url
  const text = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the sample file.`).join('\n\n')
  const message = await people.helperSays('The bean rows were measured this morning.')
  const task = await people.delegate('Measure the north bed', 'Measure the north bed before noon and report the depth.')
  const kinds = [
    ['slide', '[slide link](/docs/deck/deck.html#what-came-up)'],
    ['section of a page', '[section link](/docs/garden-notes/app/main.html#beds)'],
    ['project', '[project link](/?project=deck)'],
    ['page of this paper', '[page link](/?project=tryout&page=2)'],
    ['recognized theorem', 'Theorem 3 beside [the same theorem](/?project=tryout&item=thm:bed3)', '.doc-link'],
    ['link to that theorem', null, '.chat-link'],
    ['recognized page', 'page 3'],
    ['recognized label', 'thm:bed2'],
    ['Markdown file', `[sample.md](${await upload('sample.md', `# Sample\n\n${text}\n`)})`],
    ['Quarto file', `[beds.qmd](${await upload('beds.qmd', `# Beds\n\n${text}\n`)})`],
    ['TeX file', `[beds.tex](${await upload('beds.tex', `\\section{Beds}\n${text}\n`)})`],
    ['Lean file', `[Beds.lean](${await upload('Beds.lean', 'theorem bed : 1 + 1 = 2 := by\n  rfl\n\n'.repeat(8))})`],
    ['code file', `[beds.ts](${await upload('beds.ts', 'export const beds = 7\n'.repeat(20))})`],
    ['path with a line', 'main.tex:12'],
    ['skill', '[[gardening]]'],
    ['message', `chat#${message}`],
    ['commit', '8a57f80e4'],
    ['task', task],
    ['agent', 'beekeeper'],
    ['annotation', `«annotation:Proof note#${NOTE}»`],
    ['outline', '[outline link](/?project=tryout&outline=main.tex)'],
    ['outside page', '[outside link](https://example.org/)'],
  ]
  // The passage carries the mark the reader looks for. The zero-width spaces
  // keep a line's own name from being recognized as a reference.
  const named = name => name.replace(/page|slide|theorem|commit/gi, word => `${word[0]}\u200b${word.slice(1)}`)
  const written = kinds.filter(([, text]) => text)
  await people.helperSays([people.passage().text, '', `${WORDS}:`, '', ...written.map(([name, text], i) => `${i + 1}. ${named(name)}: ${text}`)].join('\n'))
  let line = -1
  return kinds.map(([name, text, find = LINK]) => ({ name, line: text ? ++line : line, find }))
}

export default async ({ browser, screen, origin, project, checkout, copy, people, save }) => {
  const { context: size, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  await createDocument(copy.origin)
  await linkDeck(copy, `${checkout}-deck`)
  const links = await sendLinks({ copy, people })

  for (const run of RUNS[screen]) {
    const [where, gesture] = run.split(':')
    const lines = []
    let page, tabs, early, close
    let shortOpenings = 0
    // Reader refuses a chat that doesn't open at its newest message, which has a
    // check of its own. The page is ready by then, so here it's noted and used.
    const openReader = async () => {
      const before = browser.contexts()
      try {
        return await Reader.open({ browser, origin, project, screen, seat: 'one', mode: 'normal' })
      } catch (error) {
        const context = browser.contexts().find(context => !before.includes(context))
        if (!/newest message|last line/.test(error.message)) throw error
        if (!shortOpenings++) console.log(`[${screen}] ${run}: ${error.message.slice(0, 260)}`)
        return { context, page: context.pages()[0] }
      }
    }
    // A fresh page, so one link's result can't change the next one's.
    const open = async () => {
      await close?.()
      if (where === 'index') {
        const context = await browser.newContext(size)
        await context.addInitScript(() => localStorage.setItem('tlda-device-id', 'checks-one'))
        page = await context.newPage()
        await page.goto(`${origin}/?pw=1&name=reader`)
        await page.locator('.fleet-chat-log [data-msg-id]', { hasText: WORDS }).last().waitFor({ timeout: 60_000 })
        close = () => context.close()
      } else {
        const reader = await openReader()
        page = reader.page
        close = () => reader.context.close()
        await page.evaluate(({ docview, note }) => {
          const editor = window.__tldraw_editor__
          const paper = editor.getCurrentPageShapes().find(shape => !shape.type.startsWith('fleet-') && editor.getShapePageBounds(shape.id)?.h > 200)
          const at = editor.getShapePageBounds(paper.id)
          if (!editor.getShape(note)) editor.createShape({ id: note, type: 'math-note', x: at.x + 300, y: at.y + 500, props: { text: 'Proof note about beds' } })
          if (editor.getShape(docview)) editor.deleteShape(docview)
        }, { docview: DOCVIEW, note: NOTE })
        if (where === 'docview') await page.evaluate(id => {
          const editor = window.__tldraw_editor__
          const { parentId, x, y, props } = editor.getShape(window.__checksPanel.id)
          editor.createShape({ id, type: 'fleet-docview', parentId, x: x + props.w * 1.05, y, props: { w: props.w, h: props.h * 0.6, userId: props.userId, deviceId: props.deviceId } })
        }, DOCVIEW)
      }
      page.setDefaultTimeout(15_000)
      tabs = []
      early = []
      await page.context().route(/^https?:\/\/example\.org/, route => route.fulfill({ body: 'An outside page' }))
      page.context().on('page', tab => tabs.push({ tab }))
      // A tab's first address, before a page sends itself on. A file's tab may
      // never have one of its own, because the browser downloads it instead.
      page.context().on('request', request => {
        if (!request.isNavigationRequest()) return
        let from
        try { from = request.frame() } catch { from = null }
        if (from && (from.parentFrame() || from.page() === page)) return
        const opened = tabs.find(({ tab, address }) => !address && (!from || from.page() === tab))
        if (opened) opened.address = request.url()
        else early.push(request.url())
      })
      await settled(page, 1500)
    }

    const follow = async ({ line, find }) => {
      const item = page.locator('.fleet-chat-log [data-msg-id]', { hasText: WORDS }).last().locator('li').nth(line)
      await item.evaluate(element => element.closest('.fleet-chat-log').scrollIntoView({ block: 'nearest' }))
      for (let i = 0; i < 6; i++) {
        // A chat at its newest message holds itself there until somebody scrolls,
        // so it has to see a wheel or a finger as well as the new position.
        const moved = await item.evaluate(element => {
          let list = element.parentElement
          while (list && !(list.scrollHeight > list.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(list).overflowY))) list = list.parentElement
          if (!list) return false
          const [line, view] = [element, list].map(item => item.getBoundingClientRect())
          if (line.top >= view.top + 8 && line.bottom <= view.bottom - 60) return false
          const distance = line.top - view.top - view.height / 2
          list.dispatchEvent(new WheelEvent('wheel', { deltaY: distance, bubbles: true, cancelable: true }))
          list.scrollTop += distance
          return true
        })
        await sleep(400)
        if (!moved) break
      }
      const link = item.locator(find).first()
      if (!await link.count()) return 'plain text, not a link'
      const target = gesture === 'eye' ? link.locator('xpath=preceding-sibling::*[1][contains(@class,"tlda-preview-eye")]') : link
      if (!await target.count()) return 'has no eye'
      // Only a link that is really under the pointer counts.
      const at = await target.evaluate(element => {
        const box = element.getClientRects()[0]
        const point = { x: box.x + Math.min(box.width, 60) / 2, y: box.y + box.height / 2 }
        const hit = document.elementFromPoint(point.x, point.y)
        return element.contains(hit) ? point : { covered: `${hit?.tagName}.${hit?.getAttribute('class') || ''}`.slice(0, 80) }
      })
      if (at.covered) return `NOT TRIED: under the pointer is ${at.covered}`
      const before = await settled(page, 100)
      // On the paper, clear of the chat and of the controls round the edge.
      const to = { x: size.viewport.width * 0.65, y: size.viewport.height - 120 }
      if (gesture !== 'drag') await (touch ? page.touchscreen.tap(at.x, at.y) : page.mouse.click(at.x, at.y))
      else if (touch) {
        await page.evaluate(dragInPage, { from: at, path: [{ x: at.x + 12, y: at.y + 6 }, to], touch })
        await page.evaluate(() => window.__checksDrag.end())
      } else {
        // The app needs a few frames at each point to notice what it's over.
        // Dragging what can't be dragged selects text, which the next drag would carry.
        await page.evaluate(() => getSelection().removeAllRanges())
        await page.mouse.move(at.x, at.y, { steps: 3 }); await page.mouse.down(); await sleep(150)
        for (const [point, steps] of [[{ x: at.x + 12, y: at.y + 6 }, 6], [{ x: to.x - 60, y: to.y - 40 }, 25], [to, 12]]) {
          await page.mouse.move(point.x, point.y, { steps }); await sleep(400)
        }
        await page.mouse.up()
      }
      // A dropped Markdown file takes about three seconds to appear.
      const did = changes(before, await settled(page, gesture === 'drag' ? 5000 : 1500))
      for (const opened of tabs) {
        const address = () => (opened.address ||= early.shift()) || opened.tab.url().replace(/^about:blank$/, '')
        for (let i = 0; i < 12 && !address(); i++) await sleep(250)
        did.push(steady(`new tab: ${address().replace(origin, '') || 'its address never arrived'}`))
      }
      if (!did.length && gesture === 'drag' && touch && await link.evaluate(element => element.matches('a[href]'))) {
        return 'nothing, but the browser itself starts this drag, and imitated touches cannot'
      }
      // What was dropped would be under the pointer for the next drag.
      if (gesture === 'drag') {
        await page.evaluate(kept => {
          const editor = window.__tldraw_editor__
          editor.deleteShapes(editor.getCurrentPageShapes().map(shape => shape.id).filter(id => !kept.includes(`shape ${id}`)))
        }, Object.keys(before))
        await sleep(1000)
      }
      return did.length ? did.join('; ') : 'nothing'
    }

    await open()
    for (const [i, link] of links.entries()) {
      const did = await follow(link).catch(error => `FAILED: ${error.message.split('\n')[0].slice(0, 200)}`)
      lines.push(`${link.name}: ${did}`)
      if (did !== 'nothing' || gesture === 'drag') await open()
    }
    await close()
    if (shortOpenings) console.log(`[${screen}] ${run}: the chat opened short of its newest message ${shortOpenings} times`)
    save(`${where}-${gesture}.txt`, lines.join('\n') + '\n')
    console.log(`[${screen}] ${run}\n${lines.map(line => `  ${line.slice(0, 200)}`).join('\n')}`)
  }
}
