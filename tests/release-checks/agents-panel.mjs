// The agents panel keeps its order when nothing has changed, shows full names,
// and the form for starting an agent fits.
import { createDocument } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, ms = 10_000) => {
  const deadline = Date.now() + ms
  let last
  while (!(last = await check())) { if (Date.now() > deadline) return last; await sleep(100) }
  return last
}

export const id = 'agents'
export const title = 'The agents panel keeps its order, shows names in full, and its form fits'
// A phone has no toolbar to take the panel from.
export const screens = ['laptop', 'ipad']
export const SETTINGS = { standard: { label: 'standard settings' } }

const NAMES = ['amber-gardening-lead', 'birch-notes-reviewer-opus', 'cedar', 'dahlia-watering-schedule-jr', 'elm-pm', 'fern-seed-order-checker', 'gorse', 'hazel-compost-neon', 'iris', 'juniper-frost-watch']

export async function prepare({ copy, appDir, dir }) {
  const project = await createDocument(copy.origin)
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  const agents = []
  for (const name of NAMES) agents.push(await people.addAgent(name))
  return { project, people, agents, close: () => people.close() }
}

export async function run({ browser, browserOrigin: origin, project, agents, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const pageErrors = []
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
    const problems = []
    // Everybody was active just now, so everybody's time says the same thing.
    for (const agent of agents) await agent.says()
    await sleep(3000)
    let before = await rows()
    if (new Set(before.filter(row => NAMES.includes(row.name)).map(row => row.active)).size > 1) throw new Error(`their times didn’t all say the same: ${before.map(row => `${row.name} ${row.active}`).join(', ')}`)
    for (const agent of [agents[4], agents[9], agents[1]]) {
      await agent.says(); await sleep(1800)
      const now = await rows()
      const times = list => JSON.stringify(Object.fromEntries(list.map(row => [row.name, row.active]).sort()))
      if (times(now) === times(before) && order(now) !== order(before)) problems.push(`after ${agent.name} did something, with every time still the same, the order went from “${order(before)}” to “${order(now)}”`)
      before = now
    }
    return problems.slice(0, 1)
  })

  await step('nothing moves while the pointer is on the list', async () => {
    // Long enough for the times to differ, so that activity would change the order.
    await sleep(65_000); await agents[2].says(); await sleep(2000)
    const last = (await rows()).filter(row => NAMES.includes(row.name)).at(-1)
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
    const minutes = text => /now|just/.test(text) ? 0 : /(\d+)\s*s/.test(text) ? 0 : /(\d+)\s*m/.test(text) ? Number(RegExp.$1) : /(\d+)\s*h/.test(text) ? RegExp.$1 * 60 : /(\d+)\s*d/.test(text) ? RegExp.$1 * 1440 : NaN
    const list = (await rows()).map(row => ({ ...row, minutes: minutes(row.active) })).filter(row => !Number.isNaN(row.minutes))
    const wrong = list.findIndex((row, i) => i && row.minutes < list[i - 1].minutes)
    return wrong > 0 ? [`${list[wrong].name} (${list[wrong].active}) came below ${list[wrong - 1].name} (${list[wrong - 1].active})`] : []
  })

  await step('the form for starting an agent fits and scrolls', async () => {
    await press(panel.locator('.fleet-agents-field-button[aria-label="Mint"]'))
    const picker = panel.locator('.fleet-agents-mint-picker')
    await picker.waitFor({ state: 'visible', timeout: 5000 }); await sleep(1500)
    const problems = await panel.evaluate(panel => {
      const picker = panel.querySelector('.fleet-agents-mint-picker'), outer = panel.getBoundingClientRect(), box = picker.getBoundingClientRect(), found = []
      if (box.top < outer.top - 1 || box.bottom > outer.bottom + 1 || box.left < outer.left - 1 || box.right > outer.right + 1) found.push(`the form (${Math.round(box.width)}×${Math.round(box.height)}) went outside the panel`)
      for (const part of picker.querySelectorAll('*')) {
        const style = getComputedStyle(part)
        if (part.clientHeight && part.scrollHeight > part.clientHeight + 2 && style.overflowY === 'hidden') found.push(`${part.className || part.tagName} was cut off and could not be scrolled (${part.scrollHeight} px of content in ${part.clientHeight})`)
      }
      const last = [...picker.querySelectorAll('button')].at(-1)?.getBoundingClientRect()
      if (picker.scrollHeight > picker.clientHeight + 2 && getComputedStyle(picker).overflowY === 'hidden') found.push('the form itself was cut off')
      return { found, buttons: picker.querySelectorAll('button').length, last: last && Math.round(last.bottom - box.bottom) }
    })
    if (!problems.buttons) throw new Error('the form had nothing in it to choose')
    return problems.found
  })

  report.page([{ pageErrors, notes: [] }])
  await context.close()
}
