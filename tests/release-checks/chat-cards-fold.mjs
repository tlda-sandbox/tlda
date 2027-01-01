// Cards in a chat fold and unfold when you press them, and stay as you left them.
//
// Each kind of folding card has its own press handler in the app, so each gets
// its own step: open it, see the last words it was hiding, fold it, open it again.
import { createProject, saveSettings } from './app-copy.mjs'
import { SETTINGS as CHAT_SETTINGS, writeHistory } from './chat-holds-still.mjs'
import { openPeople, READER } from './people.mjs'
import { judge, Reader } from './reader.mjs'
import { compareForScroll, createScrollProject, measureChatRowScroll, measureCompareRow } from './chat-row-scroll.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 4000) => {
  const deadline = Date.now() + ms
  while (!await check()) { if (Date.now() > deadline) return false; await sleep(50) }
  return true
}

export const id = 'cards'
export const title = 'Cards in a chat fold and unfold when you press them, and stay as you left them'
export const screens = ['laptop', 'ipad', 'iphone']
export const services = () => ({ env: { TLDA_USER: 'reader' } })
// Tool calls have to show, and thinking has to fold, for there to be cards to press.
export const SETTINGS = {
  changed: { ...CHAT_SETTINGS.changed, mode: 'normal', prefs: { ...CHAT_SETTINGS.changed.prefs, 'fold-reasoning-lines': 3 } },
  standard: CHAT_SETTINGS.standard,
}

export async function prepare({ copy, appDir, dir, settings }) {
  const project = await createScrollProject(copy.origin, createProject)
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  await saveSettings(copy.origin, READER.id, SETTINGS[settings].prefs)
  await writeHistory(people)
  return { project, people, close: () => people.close() }
}

/** How each kind of card is found, opened and folded. */
const KINDS = {
  group: { card: '.activity-prose-fold', opener: ':scope > .activity-header', closer: ':scope > .fold-collapse-shell .semantic-operation-collapse' },
  code: { card: '.code-block-wrap', opener: ':scope > .code-block-header .code-block-toggle', closer: ':scope > .fold-collapse-shell .semantic-operation-collapse' },
  thinking: { card: '.activity-reasoning-block', opener: ':scope > .reasoning-expand', closer: ':scope > .fold-collapse-shell .semantic-operation-collapse' },
  toolLine: { card: '.tool-line', opener: null, closer: ':scope > .fold-collapse-shell .semantic-operation-collapse' },
  reminders: { card: '.schedule-loop', opener: ':scope > .schedule-loop-summary .schedule-loop-toggle', closer: ':scope > .schedule-loop-summary .schedule-loop-toggle' },
}

// Runs in the page: whether words are drawn and not cut off by the card's own
// height. Words further down the chat than the panel shows still count.
function wordsShown(mark) {
  const log = window.__painted.panel()
  const text = log && window.__painted.find(mark)
  if (!text) return false
  // The words themselves: a code block can be one long run of text.
  const words = document.createTreeWalker(text, NodeFilter.SHOW_TEXT)
  while (words.nextNode() && !words.currentNode.data.includes(mark)) { /* keep looking */ }
  const range = document.createRange()
  const at = words.currentNode.data.indexOf(mark)
  range.setStart(words.currentNode, at)
  range.setEnd(words.currentNode, at + mark.length)
  const box = range.getBoundingClientRect()
  for (let outer = text; outer && outer !== log; outer = outer.parentElement) {
    if (getComputedStyle(outer).overflowY === 'visible') continue
    if (box.top >= outer.getBoundingClientRect().bottom - 1) return false
  }
  return true
}

// Runs in the page: marks the part of a card to press, and says where it is in
// the panel and which passage comes just above the card. Null if it is not
// there. The card's own words don't count: they wrap again when it opens.
function aimAt({ card, part, mark }) {
  document.querySelectorAll('[data-checks-target]').forEach(item => item.removeAttribute('data-checks-target'))
  const found = [...window.__painted.panel().querySelectorAll(card)].findLast(item => item.textContent.includes(mark))
  const target = found && (part ? found.querySelector(part) : found)
  if (!target) return null
  target.setAttribute('data-checks-target', '')
  const panel = window.__painted.panel().getBoundingClientRect()
  const box = target.getBoundingClientRect()
  const top = box.top - panel.top
  const above = window.__painted.visibleMarks().filter(item => item.top < top && !found.textContent.includes(item.mark))
  return { top, bottom: box.bottom - panel.top, height: panel.height, above: above.at(-1)?.mark ?? null }
}

export async function run({ browser, browserOrigin: origin, project, screen, settings, people, report, only = '' }) {
  const { mode, autoFoldSeconds } = SETTINGS[settings]
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'one', mode })
  const { page } = reader
  const shown = mark => page.evaluate(wordsShown, mark)
  // Scrolls until what is to be pressed is in view, as a person has to. Left to
  // itself Playwright would scroll there too, and that would look like movement.
  const aim = async (kind, part, mark) => {
    for (let tries = 0; tries < 12; tries++) {
      const target = await page.evaluate(aimAt, { card: KINDS[kind].card, part: KINDS[kind][part], mark })
      if (!target) throw new Error(`there is nothing to press to ${part === 'opener' ? 'open' : 'fold'} the card`)
      const { top, bottom, height } = target
      if (top >= 0 && bottom <= height) return target
      await reader.scroll(top < 0 ? top - 60 : Math.min(bottom - height + 60, top - 60))
      await reader.settle()
    }
    throw new Error('what should be pressed could not be scrolled into view')
  }
  const press = async (kind, part, mark) => { await aim(kind, part, mark); await reader.press('[data-checks-target]') }

  const step = async (name, body) => {
    if (!name.includes(only)) return
    reader.doing = name
    const outcome = { name, places: [] }
    try {
      const problems = await body()
      const scroll = await page.evaluate(measureChatRowScroll)
      if (!scroll.rows) problems.push('No rows mounted in the chat list')
      for (const item of scroll.problems) problems.push(`${item.row} has ${item.element} scrolling at ${item.height} px for ${item.content} px of content`)
      outcome.places.push({ where: 'in the chat', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 400) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, reader, reader.lastFrames ?? null)
    report.step(outcome)
    await reader.toNewest().catch(() => reader.load())
  }

  /**
   * Puts a card in the chat between two messages, far enough up that the reader
   * is not at the newest message, and brings it into view. `send` returns the
   * first and last words of what the card holds.
   */
  const place = async send => {
    const before = people.passagesOf(3)
    await people.helperSays(before.text)
    const card = await send()
    // Chats and an agent's work travel separately: a chat sent straight away can
    // get there first and split the work into two cards.
    await reader.waitToArrive(card.last)
    await sleep(1000)
    const after = people.passagesOf(12)
    await people.helperSays(after.text)
    await reader.waitToArrive(after.marks[11])
    await reader.read(before.marks[2], 0.15)
    return { ...card, above: before.marks[2] }
  }

  await step('compare and permission cards have no vertical scroll box', async () => {
    const compare = people.passage(1).mark
    await people.helperSays(compareForScroll(project, compare))
    await reader.waitToArrive(compare)
    const measured = await measureCompareRow(page)
    const problems = measured.problems.map(item => `${item.element} scrolls in row ${item.row} (${item.height} of ${item.content} px)`)

    const prompt = people.passagesOf(20)
    people.terminalAttention('permission requested', prompt.text)
    await reader.waitToArrive(prompt.marks[0])
    const permission = page.locator('.fleet-chat-log .lc-permission-card').filter({ hasText: prompt.marks[0] }).first()
    await permission.locator('.lc-approve-btn').waitFor()
    if (!(await permission.innerText()).includes(prompt.marks.at(-1))) problems.push('The end of the permission text was missing')
    return problems
  })

  await step('message rows with text, an image, and an edit scroll with the list', async () => {
    const text = people.passagesOf(19)
    await people.helperSays(text.text)
    await reader.waitToArrive(text.marks[0])
    await page.locator('.fleet-chat-log [data-chat-item-key]').filter({ hasText: text.marks[0] }).first().waitFor()
    const textRows = await page.evaluate(measureChatRowScroll)
    const image = people.passage(1).mark
    const id = await people.sendImage(image)
    await reader.waitToArrive(image)
    const row = page.locator(`.fleet-chat-log [data-msg-id="${id}"]`)
    await row.locator('img').first().waitFor()
    const imageRows = await page.evaluate(measureChatRowScroll)
    const edited = people.passage(1).mark
    await people.amend(id, edited)
    await reader.waitToArrive(edited)
    await row.locator('.amend-versions').waitFor()
    return [...textRows.problems, ...imageRows.problems].map(item => `${item.element} scrolls in row ${item.row} (${item.height} of ${item.content} px)`)
  })

  /** Presses to open or fold, and says what was wrong with what happened. */
  const pressAndWatch = async (kind, part, card, when) => {
    const problems = []
    const wanted = part === 'opener'
    const { above } = await aim(kind, part, card.first)
    if (wanted && !above) throw new Error('there was no text above the card to follow')
    const frames = await reader.record(above, async () => {
      await reader.press('[data-checks-target]')
      if (!await until(async () => await shown(card.last) === wanted)) problems.push(`${when}, the card didn’t ${wanted ? 'open' : 'fold'}`)
      // One press handled twice opens a card and folds it straight back.
      await sleep(1000)
      if (!problems.length && await shown(card.last) !== wanted) problems.push(`${when}, the card ${wanted ? 'opened and then folded' : 'folded and then opened'} again by itself`)
    })
    // What is above the card stays where it is while the card opens below it.
    if (wanted) problems.push(...judge(frames, { restingGap: reader.restingGap }).problems.map(problem => `${when}, ${problem}`))
    return problems
  }

  const foldsAndUnfolds = async (kind, send) => {
    const card = await place(send)
    if (kind !== 'group') await openGroup(card)
    else if (autoFoldSeconds && await shown(card.last)) {
      // This card starts open and counts down, so the first press folds it.
      await press('group', 'closer', card.first)
      if (!await until(async () => !await shown(card.last))) return ['pressing Collapse before the countdown ended didn’t fold the card']
      await reader.read(card.above, 0.15)
    }
    if (await shown(card.last)) throw new Error('the card was not folded to begin with')
    const problems = await pressAndWatch(kind, 'opener', card, 'pressed to open')
    if (problems.length) return problems
    problems.push(...await pressAndWatch(kind, 'closer', card, 'pressed to fold'))
    if (problems.length) return problems
    await reader.read(card.above, 0.15)
    return pressAndWatch(kind, 'opener', card, 'pressed to open a second time')
  }
  // A card inside a group of an agent's work is reached by opening the group.
  const openGroup = async card => {
    const folded = await page.evaluate(({ selector, mark }) => [...window.__painted.panel().querySelectorAll(selector)].findLast(item => item.textContent.includes(mark))?.classList.contains('collapsed') === true, { selector: KINDS.group.card, mark: card.first })
    if (!folded) return
    await press('group', 'opener', card.first)
    await sleep(500)
    await reader.read(card.above, 0.15)
  }

  const lines = (count, line) => Array.from({ length: count }, (_, i) => line(i + 1))
  const code = () => {
    const [first, last] = [people.passage(1).mark, people.passage(1).mark]
    return { first, last, text: [`const ${first} = 'north bed'`, ...lines(24, i => `const bed${i} = ${i}`), `const ${last} = 'cold frame'`].join('\n') }
  }

  const sends = {
    'a long code block': ['code', async () => { const block = code(); await people.helperSays(`\`\`\`js\n${block.text}\n\`\`\``); return block }],
    'a group of an agent’s work': ['group', async () => {
      const wrote = people.passagesOf(6)
      people.startTool('ls beds').finish({ line: 'north\nsouth' })
      people.helperWrites(wrote.text)
      people.helperWrites(people.passagesOf(1).text)
      return { first: wrote.marks[0], last: wrote.marks[5] }
    }],
    'an agent’s thinking': ['thinking', async () => {
      const thought = people.passagesOf(9)
      people.helperThinks(thought.text)
      return { first: thought.marks[0], last: thought.marks[8] }
    }],
    'a long command': ['code', async () => {
      const [first, last] = [people.passage(1).mark, people.passage(1).mark]
      const command = [`echo ${first}`, ...lines(24, i => `echo bed ${i}`), `echo ${last}`].join('\n')
      people.startTool(command).finish({ line: 'ok' })
      return { first, last }
    }],
    'a tool call with a long name for what it reads': ['toolLine', async () => {
      const [first, last] = [people.passage(1).mark, people.passage(1).mark]
      const path = `${first}/${lines(24, i => `bed-${i}`).join('/')}/${last}.txt`
      people.startTool(path, { query: path }, 'CustomTool').finish({ line: 'ok' })
      return { first, last }
    }],
    'a run of reminders': ['reminders', async () => {
      // Folded, the run shows its latest reminder and hides the earlier ones.
      const earliest = people.passage(1).mark
      for (const [delaySeconds, reason] of [[60, earliest], [120, 'check the hose'], [180, 'check the frame']]) {
        people.startTool(`delaySeconds: ${delaySeconds}, reason: ${reason}`, { delaySeconds, reason }, 'ScheduleWakeup').finish({ line: 'ok' })
      }
      return { first: earliest, last: earliest }
    }],
  }
  for (const [what, [kind, send]] of Object.entries(sends)) await step(`${what} opens and folds`, () => foldsAndUnfolds(kind, send))

  await step('cards stay as you left them', async () => {
    let wrote, running
    const opened = await place(async () => {
      const block = code()
      wrote = people.passagesOf(3)
      people.helperWrites(wrote.text)
      running = people.startTool('water-beds --all')
      people.startTool('save beds.js', { file_path: '/garden/beds.js', content: block.text }, 'Write').finish({ line: 'ok' })
      return block
    })
    const leftAlone = await (async () => {
      const block = code()
      await people.helperSays(`\`\`\`js\n${block.text}\n\`\`\``)
      await people.helperSays(people.passagesOf(10).text)
      await reader.waitToArrive(block.last)
      return block
    })()
    await openGroup(opened)
    await reader.read(opened.above, 0.15)
    if (await shown(wrote.marks[2]) === false) throw new Error('the group of work holding the card did not open')
    const problems = await pressAndWatch('code', 'opener', opened, 'pressed to open')
    if (problems.length) return problems

    const look = async when => {
      await reader.read(opened.above, 0.15)
      if (!await shown(opened.last)) problems.push(`the card you opened was folded ${when}`)
      await reader.read(leftAlone.first, 0.3)
      if (await shown(leftAlone.last)) problems.push(`the card you never touched was open ${when}`)
    }
    // The rest of the group changes, so the app draws the open card again.
    const result = people.passage(1).mark
    await people.helperSays(people.passagesOf(2).text)
    running.finish({ line: `${result} watered` })
    await reader.waitToArrive(result)
    await sleep(800)
    await look('after more of the agent’s work arrived')
    await reader.read(opened.above, 0.15)
    if (!await page.evaluate(mark => window.__painted.panel().textContent.includes(mark), result)) throw new Error('the work that arrived was never shown')
    // Far enough away that the app stops drawing these rows, and back.
    await reader.toNewest()
    const height = await page.evaluate(() => window.__painted.panel().clientHeight)
    for (let i = 0; i < 25; i++) { await reader.scroll(-height * 0.9); await sleep(80) }
    if (await shown(opened.last)) throw new Error('the card was still drawn after scrolling far away, so coming back to it tests nothing')
    await reader.settle()
    await look('after you scrolled far away and back')
    return problems
  })

  report.page([reader])
  await reader.close()
}
