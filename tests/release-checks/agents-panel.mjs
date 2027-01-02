// The agents panel keeps its order when nothing has changed, shows full names,
// and the form for starting an agent fits.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDocument } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { Reader, SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'agents'
export const title = 'The agents panel keeps its order, shows names in full, and its form fits'
// A phone has one chat and no panels, so there the list of agents is the one in
// the chat's filter, and only that is looked at.
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

const NAMES = ['amber-gardening-lead', 'birch-notes-reviewer-opus', 'cedar', 'dahlia-watering-schedule-jr', 'elm-pm', 'fern-seed-order-checker', 'gorse', 'hazel-compost-neon', 'iris', 'juniper-frost-watch']
// Agents that have started agents of their own.
const FAMILIES = { 'thistle-lead': Array.from({ length: 12 }, (_, i) => `row-${i + 1}`), 'sorrel-writer': ['baseline', 'mixed'], tansy: ['handbook'] }
const BEDS = ['north', 'south', 'east', 'west', 'herb', 'rose', 'bean', 'onion', 'squash', 'potato', 'lettuce', 'carrot', 'tomato', 'berry'].map(kind => `${kind}-bed`)

export async function prepare({ copy, appDir, dir }) {
  const project = await createDocument(copy.origin)
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  const agents = []
  const parents = {}
  for (const name of Object.keys(FAMILIES)) parents[name] = await people.addAgent(name)
  // Turn about, so that no family arrives all together.
  for (let i = 0; i < 12; i++) for (const [name, names] of Object.entries(FAMILIES)) if (names[i]) await people.addSubagent(parents[name], names[i])
  for (const name of NAMES) agents.push(await people.addAgent(name))
  // The form offers the projects linked on the machine. More of them than it has room for.
  for (const bed of BEDS) {
    const checkout = join(dir, bed)
    mkdirSync(checkout)
    writeFileSync(join(checkout, 'notes.md'), `# The ${bed}\n\nWhat is planted there.\n`)
    const git = (...args) => execFileSync('git', args, { cwd: checkout, env: copy.env, encoding: 'utf8' })
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'Start')
    await copy.cli(['project', 'link', bed, 'notes.md'], checkout)
  }
  return { project, people, agents, close: () => people.close() }
}

// Subagents belong with the agent that started them, folded away until asked
// for: in this panel, and in the list a chat's filter offers.
/** Looks at one of the two lists: every row, top to bottom, with how many subagents its arrow says it has. */
const listIn = root => ({
  rows: async () => {
    // It draws only the rows near what is on screen, so go down it a little at a time.
    const found = await root.evaluate(async root => {
      const drawn = () => [...root.querySelectorAll('.fleet-agents-row[data-agent-name]')], paint = () => new Promise(done => setTimeout(done, 120))
      let list = drawn()[0]?.parentElement
      while (list && !(/auto|scroll/.test(getComputedStyle(list).overflowY) && list.scrollHeight > list.clientHeight + 1)) list = list.parentElement
      const seen = new Map(), look = () => { for (const row of drawn()) seen.set(row.dataset.agentName, { name: row.dataset.agentName, count: Number(row.querySelector('[data-child-count]')?.dataset.childCount ?? 0), top: row.getBoundingClientRect().top + (list?.scrollTop ?? 0) }) }
      if (list) { list.scrollTop = 0; await paint() }
      look()
      while (list && list.scrollTop + list.clientHeight < list.scrollHeight - 2) { const was = list.scrollTop; list.scrollTop += list.clientHeight / 2; await paint(); look(); if (list.scrollTop === was) break }
      if (list) { list.scrollTop = 0; await paint() }
      return [...seen.values()].sort((a, b) => a.top - b.top)
    })
    return found
  },
  // The row may have to be scrolled to, which pressing it does.
  arrow: name => root.locator(`.fleet-agents-row[data-agent-name="${name}"] .fleet-agents-row-controls button, .fleet-agents-row[data-agent-name="${name}"] [data-child-count]`).first(),
})
/** What is wrong with where the subagents are, given which families should be open. */
const grouped = (rows, open) => {
  const problems = [], names = rows.map(row => row.name)
  for (const [parent, children] of Object.entries(FAMILIES)) {
    const at = names.indexOf(parent)
    if (at < 0) { problems.push(`${parent} was not in the list`); continue }
    const shown = names.filter(name => name.startsWith(`${parent}:`)), wanted = open.includes(parent) ? children.length : 0
    if (shown.length !== wanted) problems.push(`${parent} showed ${shown.length} of its ${children.length} subagents, and not ${wanted}`)
    const below = names.slice(at + 1, at + 1 + shown.length)
    const stray = shown.filter(name => !below.includes(name))
    if (stray.length) problems.push(`${stray.join(', ')} ${stray.length === 1 ? 'was' : 'were'} not under ${parent}: the list went ${names.join(', ')}`)
  }
  return problems.length ? [...problems.slice(0, 3), `the list was ${names.join(', ')}`] : []
}
const foldsAndOpens = async (list, pressIt) => {
  await until(async () => (await list.rows()).filter(row => FAMILIES[row.name]).length === 3, 8000)
  const problems = grouped(await list.rows(), []).map(problem => `to begin with, ${problem}`)
  const rows = await list.rows()
  for (const [parent, children] of Object.entries(FAMILIES)) { const row = rows.find(row => row.name === parent); if (row && row.count !== children.length) problems.push(`${parent}’s arrow said it had ${row.count} subagents, and not ${children.length}`) }
  if (problems.length) return problems
  const open = []
  for (const parent of ['sorrel-writer', 'thistle-lead']) {
    await pressIt(list.arrow(parent)); open.push(parent); await sleep(700)
    problems.push(...grouped(await list.rows(), open).map(problem => `after opening ${open.join(' and ')}, ${problem}`))
    if (problems.length) return problems
  }
  // The arrow goes on to the agent's own details before it folds again.
  for (let i = 0; i < 3 && (await list.rows()).some(row => row.name.startsWith('thistle-lead:')); i++) { await pressIt(list.arrow('thistle-lead')); await sleep(700) }
  problems.push(...grouped(await list.rows(), ['sorrel-writer']).map(problem => `after folding thistle-lead again, ${problem}`))
  return problems
}

export async function run({ browser, browserOrigin: origin, project, agents, people, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const pageErrors = []

  // First, because it needs only a chat.
  const inFilter = 'in a chat’s filter too, subagents fold into their parent’s row, and open under it'
  if (inFilter.includes(only)) {
    const outcome = { name: inFilter, places: [] }
    let reader
    try {
      for (let i = 0; i < 3; i++) await people.helperSays(people.passagesOf(2).text)
      reader = await Reader.open({ browser, origin, project, screen, seat: 'filterer', mode: 'normal' })
      const chat = reader.page.locator('.fleet-hud .fleet-chat-shape:visible').first(), pressIt = async locator => { if (touch) await locator.tap(); else await locator.click() }
      // Its small buttons are on a layer of their own, and show as you point at the chat.
      // Safari on an iPad says the same after a tap, and the test WebKit doesn't, so this is a mouse on both.
      const box = await chat.boundingBox(); await reader.page.mouse.move(box.x + box.width - 60, box.y + box.height * 0.4); await reader.page.mouse.move(box.x + box.width - 60, box.y + box.height * 0.45); await sleep(500)
      let button = null
      for (const one of await reader.page.locator('.fleet-filter-btn').all()) if (await one.evaluate(item => { const at = item.getBoundingClientRect(); return at.width > 0 && item.contains(document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2)) })) { button = one; break }
      if (!button) throw new Error('the chat had no filter button on screen')
      await pressIt(button); await sleep(2500)
      const list = listIn(chat), problems = await foldsAndOpens(list, pressIt)
      outcome.places.push({ where: 'in the filter', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok && reader) await report.evidence(inFilter, reader, null)
    report.step(outcome)
    if (reader) await reader.close()
  }
  if (screen === 'iphone') return

  const context = await browser.newContext(contextOptions)
  await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
  await page.goto(`${origin}/?project=${project}&name=reader`)
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
  await sleep(3000)
  const { width, height } = page.viewportSize()
  // Take the panel from the toolbar and put it down, as a person does.
  await page.locator('.fleet-shapes-btn').click()
  const item = await page.locator('.fleet-shapes-palette button', { hasText: /^Agents$/ }).boundingBox()
  await page.mouse.move(item.x + 10, item.y + 8); await page.mouse.down()
  await page.mouse.move(item.x + 60, item.y + 40, { steps: 4 }); await page.mouse.move(width / 2, height / 2, { steps: 6 }); await sleep(200)
  await page.mouse.up(); await sleep(3000)
  const panel = page.locator('.fleet-hud .fleet-agents-shape:visible').first()
  const away = () => page.mouse.move(5, height - 5)
  const rows = () => panel.evaluate(panel => [...panel.querySelectorAll('.fleet-agents-row[data-agent-name]')].map(row => ({
    name: row.dataset.agentName, active: row.querySelector('.fleet-agents-col-seen')?.textContent.trim() ?? '', top: Math.round(row.getBoundingClientRect().top),
  })).sort((a, b) => a.top - b.top))
  const order = list => list.map(row => row.name).join(', ')
  const step = async (name, body, { empty = false, knownFault = false } = {}) => {
    if (!name.includes(only)) return
    const outcome = { name, knownFault, places: [] }
    try {
      if (!empty && !(await rows()).length) throw new Error('the list was empty, even with no filter')
      const problems = await body()
      outcome.places.push({ where: 'in the panel', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await rows().catch(() => null))
    report.step(outcome)
    await page.keyboard.press('Escape').catch(() => {})
    await away()
  }

  // It starts with this project's agents, says so, and offers the rest.
  await step('pressing “Show all” shows everyone', async () => {
    const button = panel.locator('.fleet-agents-scope-btn', { hasText: 'Show all' }).first()
    if (!await until(() => button.count(), 10_000)) throw new Error('an empty list didn’t offer “Show all”')
    await press(button)
    return await until(async () => (await rows()).length, 5000) ? [] : ['pressing it did nothing']
  }, { empty: true })
  // The other steps shouldn't fail for the same reason: this × does the same.
  if (!(await rows()).length) { await press(panel.locator('.fleet-agents-clear-filter-btn').first()); await until(async () => (await rows()).length) }

  await step('with no filter, every agent is there', async () => {
    let missing
    await until(async () => { const shown = new Set((await rows()).map(row => row.name)); missing = NAMES.filter(name => !shown.has(name)); return !missing.length }, 8000)
    return missing.length ? [`${missing.join(', ')} ${missing.length === 1 ? 'was' : 'were'} not in the list`] : []
  })

  await step('names are shown in full', async () => {
    const cut = await panel.evaluate(panel => [...panel.querySelectorAll('.fleet-agents-row[data-agent-name]')].flatMap(row => {
      const cell = row.querySelector('.fleet-agents-col-name'), text = [...cell.querySelectorAll('span')].at(-1), box = cell.getBoundingClientRect(), words = text.getBoundingClientRect()
      return words.right > box.right + 1 ? [{ name: row.dataset.agentName, shown: Math.round((box.right - words.left) / words.width * 100), panel: Math.round(panel.getBoundingClientRect().width) }] : []
    }))
    return cut.length ? [`in a panel ${cut[0].panel} px wide, ${cut.length} names were cut off: ${cut.map(item => `${item.name} (${item.shown}% showing)`).join(', ')}`] : []
  }, { knownFault: true }) // since Nov 12; where the room should come from is Skip's to decide

  await step('agents don’t change places while the times shown stay the same', async () => {
    await away(); await sleep(1500)
    // Everybody does something, and again 20 seconds later the other way round.
    // An open panel hears of the second only when the first is nearly a minute
    // old, so watch past that. Everybody was active under a minute ago all along,
    // so everybody should say “now” and stay put.
    for (const agent of agents) await agent.says()
    await sleep(20_000)
    for (const agent of agents.toReversed()) await agent.says()
    const again = Date.now(), problems = []
    const look = async () => (await rows()).filter(row => NAMES.includes(row.name))
    const said = list => list.map(row => `${row.name} ${row.active}`).join(', ')
    const first = await look()
    if (first.length !== NAMES.length || first.some(row => row.active !== 'now')) throw new Error(`they didn’t all say “now” to begin with: ${said(first)}`)
    while (Date.now() < again + 50_000 && !problems.length) {
      await sleep(250)
      const now = await look(), seconds = Math.round((Date.now() - again) / 1000)
      const old = now.filter(row => row.active !== 'now')
      if (old.length) problems.push(`${seconds} s after everybody was last active, the list said ${said(old)}`)
      else if (order(now) !== order(first)) problems.push(`with everybody still saying “now”, the order went from “${order(first)}” to “${order(now)}”`)
    }
    return problems.slice(0, 1)
  })

  const activeMinutes = text => /now|just/.test(text) ? 0 : /(\d+)\s*s/.test(text) ? 0 : /(\d+)\s*m/.test(text) ? Number(RegExp.$1) : /(\d+)\s*h/.test(text) ? RegExp.$1 * 60 : /(\d+)\s*d/.test(text) ? RegExp.$1 * 1440 : NaN
  // Active rows stay still within the 3-minute working band so colleagues working
  // together do not jump over each other. Wait until quiet rows cross 3m before
  // expecting a returning agent to move past them.
  const waitQuiet = async (names = null) => {
    const ok = await until(async () => {
      const list = (await rows()).filter(row => !names || names.includes(row.name))
      return list.length > 0 && list.every(row => activeMinutes(row.active) >= 3)
    }, 200_000)
    if (!ok) {
      const seen = (await rows()).map(row => `${row.name} ${row.active}`).join(', ')
      throw new Error(`the list never settled past 3m: ${seen}`)
    }
  }

  await step('an agent that has just done something says “now” and goes to the top', async () => {
    await away()
    await waitQuiet()
    const last = (await rows()).filter(row => NAMES.includes(row.name)).at(-1)
    if (/now/.test(last.active)) throw new Error(`${last.name} already said ${last.active}`)
    await agents.find(item => item.name === last.name).says()
    let now
    if (await until(async () => { now = (await rows()).find(row => row.name === last.name); const top = (await rows())[0].name; return /now/.test(now.active) && top === last.name }, 6000)) return []
    return [`${last.name} said ${now.active} and was number ${(await rows()).findIndex(row => row.name === last.name) + 1} in the list`]
  })

  await step('nothing moves while the pointer is on the list', async () => {
    // Pick a quiet (>= 3m) agent below other quiet rows so its activity will move
    // it up once the pointer leaves.
    const quietCandidate = async () => (await rows()).filter(row => NAMES.includes(row.name) && activeMinutes(row.active) >= 3)
    if ((await quietCandidate()).length < 2) await waitQuiet()
    const last = (await quietCandidate()).at(-1)
    const box = await panel.locator(`.fleet-agents-row[data-agent-name="${last.name}"]`).boundingBox()
    await page.mouse.move(box.x + 60, box.y + box.height / 2); await sleep(500)
    const before = await rows()
    const agent = agents.find(item => item.name === last.name)
    await agent.says(); await sleep(3000)
    const held = await rows()
    await away(); await sleep(2500)
    const after = await rows()
    if (order(after) === order(before)) throw new Error(`${last.name}’s activity changed nothing even afterwards, so this proves nothing: ${after.map(row => `${row.name} ${row.active}`).join(', ')}`)
    return order(held) === order(before) ? [] : [`the order went from “${order(before)}” to “${order(held)}” under the pointer`]
  })

  await step('the most recently active come first', async () => {
    await away(); await agents[6].says(); await sleep(2500)
    const list = (await rows()).map(row => ({ ...row, minutes: activeMinutes(row.active) })).filter(row => !Number.isNaN(row.minutes))
    // Live order keeps active rows (< 3m) ahead of quiet rows (>= 3m) without
    // reshuffling quiet rows as minute boundaries pass.
    const firstQuiet = list.findIndex(row => row.minutes >= 3)
    const strayActive = firstQuiet >= 0 ? list.slice(firstQuiet + 1).find(row => row.minutes < 3) : null
    if (strayActive) return [`${strayActive.name} (${strayActive.active}) came below quiet ${list[firstQuiet].name} (${list[firstQuiet].active})`]
    const gorse = list.find(row => row.name === agents[6].name)
    if (!gorse || gorse.minutes !== 0) return [`${agents[6].name} said ${gorse?.active ?? 'nothing'} instead of “now”`]
    return []
  })

  await step('pressing a column’s heading sorts by it', async () => {
    const heading = label => panel.locator('.fleet-agents-sort-header', { hasText: label }).first()
    const known = async () => (await rows()).map(row => row.name).filter(name => NAMES.includes(name))
    // Twice, because the list can start out in one of the two orders by itself.
    await press(heading('Agent')); await sleep(1000); const once = await known()
    await press(heading('Agent')); await sleep(1000); const twice = await known()
    const sorted = [...NAMES].sort().join(), byName = [sorted, sorted.split(',').toReversed().join()]
    const problems = byName.includes(once.join()) && byName.includes(twice.join()) && once.join() !== twice.join() ? [] : [`pressing Agent gave “${once.join(', ')}”, and pressing it again “${twice.join(', ')}”`]
    // Back to the order it starts in, with the newest first.
    await press(heading('Active')); await sleep(1000)
    if (!/▾/.test(await heading('Active').innerText())) { await press(heading('Active')); await sleep(1000) }
    if (!/▾/.test(await heading('Active').innerText())) problems.push('pressing Active didn’t sort by it')
    const byRecency = (await rows()).map(row => ({ ...row, minutes: activeMinutes(row.active) })).filter(row => !Number.isNaN(row.minutes))
    const wrong = byRecency.findIndex((row, i) => i && row.minutes < byRecency[i - 1].minutes)
    if (wrong > 0) problems.push(`after sorting by Active, ${byRecency[wrong].name} (${byRecency[wrong].active}) came below ${byRecency[wrong - 1].name} (${byRecency[wrong - 1].active})`)
    return problems
  })

  let form
  await step('the form for starting an agent fits and scrolls', async () => {
    await press(panel.locator('.fleet-agents-field-button[aria-label="Mint"]'))
    const picker = panel.locator('.fleet-agents-mint-picker')
    await picker.waitFor({ state: 'visible', timeout: 5000 }); await sleep(500)
    const outside = await panel.evaluate(panel => {
      const outer = panel.getBoundingClientRect(), box = panel.querySelector('.fleet-agents-mint-picker').getBoundingClientRect()
      return box.top < outer.top - 1 || box.bottom > outer.bottom + 1 || box.left < outer.left - 1 || box.right > outer.right + 1
        ? [`the form (${Math.round(box.width)}×${Math.round(box.height)}) went outside the panel (${Math.round(outer.width)}×${Math.round(outer.height)})`] : []
    })
    if (outside.length) return outside
    const choices = picker.locator('.fleet-agents-mint-choices')
    // Two machines are connected, the agents' and the one with the projects, so it asks which.
    await press(picker.locator('.fleet-agents-mint-option', { hasText: 'machine:' }))
    await press(choices.locator('button', { hasText: 'loopback' }).first())
    await press(picker.locator('.fleet-agents-mint-field', { hasText: /^project$/ }))
    const offered = () => choices.locator('button').allInnerTexts()
    if (!await until(async () => { const names = (await offered()).join(' '); return BEDS.every(bed => names.includes(bed)) }, 15_000)) throw new Error(`the form offered ${(await offered()).join(', ') || `no projects: ${await choices.innerText()}`}`)
    const size = await choices.evaluate(list => ({ room: list.clientHeight, content: list.scrollHeight }))
    if (size.content < size.room + 40) throw new Error(`the ${size.content} px of projects fitted in ${size.room}, so scrolling them was not tested`)
    let wheel = []
    if (!touch) {
      const box = await choices.boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.wheel(0, 2000); await sleep(600)
      if (await choices.evaluate(list => list.scrollTop + list.clientHeight < list.scrollHeight - 2)) wheel = ['the mouse wheel didn’t scroll the projects to the end']
    }
    const problems = await panel.evaluate(panel => {
      const picker = panel.querySelector('.fleet-agents-mint-picker'), found = []
      for (const part of picker.querySelectorAll('*')) {
        const style = getComputedStyle(part)
        if (part.clientHeight && part.scrollHeight > part.clientHeight + 2 && style.overflowY === 'hidden') found.push(`${part.className || part.tagName} was cut off and could not be scrolled (${part.scrollHeight} px of content in ${part.clientHeight})`)
      }
      // Fitting isn't enough: every choice has to come wholly into view, with nothing on top of it.
      const buttons = [...picker.querySelectorAll('button')].filter(button => button.getClientRects().length), hidden = [], covered = []
      for (const button of buttons) {
        const scroller = (() => { for (let up = button.parentElement; up && up !== picker.parentElement; up = up.parentElement) if (/auto|scroll/.test(getComputedStyle(up).overflowY) && up.scrollHeight > up.clientHeight) return up })()
        const was = scroller?.scrollTop
        if (scroller) scroller.scrollTop += button.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (scroller.clientHeight - button.offsetHeight) / 2
        const at = button.getBoundingClientRect(), x = at.left + at.width / 2
        const over = [at.top + 2, at.bottom - 2].map(y => document.elementFromPoint(x, y)).filter(top => !button.contains(top))
        const list = over.length && over.every(top => top?.closest('.fleet-agents-spawn-error')) ? covered : hidden
        if (over.length) list.push(button.innerText.trim().split('\n')[0] || button.getAttribute('aria-label') || button.className)
        if (scroller) scroller.scrollTop = was
      }
      if (hidden.length) found.push(`${hidden.length} of ${buttons.length} buttons couldn’t be brought fully into view: ${hidden.slice(0, 6).join(', ')}`)
      if (picker.scrollHeight > picker.clientHeight + 2 && getComputedStyle(picker).overflowY === 'hidden') found.push('the form itself was cut off')
      return { found, covered, message: panel.querySelector('.fleet-agents-spawn-error')?.innerText, buttons: buttons.length }
    })
    if (!problems.buttons) throw new Error('the form had nothing in it to choose')
    form = problems
    return [...wheel, ...problems.found]
  })

  await step('the form’s message doesn’t cover its choices', async () => {
    if (!form) throw new Error('the form was not looked at')
    if (!form.message) throw new Error('the form showed no message, so this proves nothing')
    return form.covered.length ? [`“${form.message}” covered ${form.covered.join(', ')}, even scrolled to the end`] : []
  })

  await step('an agent’s subagents fold into its row, and open under it', async () => {
    const showAll = panel.locator('.fleet-agents-scope-btn', { hasText: 'Show all' }).first()
    if (await showAll.count()) { await press(showAll); await sleep(1500) }
    return foldsAndOpens(listIn(panel), press)
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
