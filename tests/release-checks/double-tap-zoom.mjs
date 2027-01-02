// Two quick taps on the front page's controls must both work, and the second
// must not reach iOS as a double tap, which zooms the page. The test browser
// doesn't zoom, so check the canceled touchend on buttons. The exception is
// tapping into Find, which needs its native tap and a 16px layout font.
import { saveSettings } from './app-copy.mjs'
import { READER } from './people.mjs'
import { Reader } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const name = 'two quick taps on a phone both work and cannot zoom the front page'

export async function run({ browser, browserOrigin: origin, project, screen, report, only = '' }) {
  if (screen !== 'iphone' || !name.includes(only)) return
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'double-tap', mode: 'normal', place: 'the front page' })
  const { page } = reader, outcome = { name, places: [] }
  try {
    await page.waitForSelector('.phone-toc-btn')
    await page.evaluate(() => {
      window.__taps = []; window.__clicks = []
      // Added after the page's own listener on this element, so it runs after it.
      document.querySelector('.PickerScreen').addEventListener('touchend', event => window.__taps.push(event.defaultPrevented))
      document.addEventListener('click', event => {
        window.__clicks.push(!!event.target.closest('.conv-contact-name[aria-checked="true"]'))
      }, true)
    })
    const tapTwice = async (selector, gap, intoFind = false) => {
      const box = await page.locator(selector).first().boundingBox()
      const x = box.x + box.width / 2, y = box.y + box.height / 2
      await page.evaluate(() => { window.__taps = []; window.__clicks = [] })
      await page.touchscreen.tap(x, y)
      await sleep(gap)
      let nextY = y
      if (intoFind) {
        // Stay within the guard's 60px radius so the input exception is exercised.
        const find = await page.locator('.conv-agent-popover input[type="search"]').boundingBox()
        nextY = find.y + 8
        if (Math.abs(nextY - y) > 60) throw new Error('Find is too far from the first tap to test the zoom guard')
      }
      await page.touchscreen.tap(x, nextY)
      await sleep(250)
      return page.evaluate(() => ({ taps: window.__taps, clicks: window.__clicks.length, current: window.__clicks[1] }))
    }
    const expect = async (where, selector, current = false) => {
      const problems = []
      const quick = await tapTwice(selector, 150)
      if (quick.taps.length !== 2 || quick.taps[0] || !quick.taps[1]) problems.push(`quick taps: canceled=${JSON.stringify(quick.taps)}, expected [false,true]`)
      if (quick.clicks !== 2) problems.push(`quick taps: ${quick.clicks} clicks, expected 2`)
      await sleep(900)
      const slow = await tapTwice(selector, 1000)
      if (slow.taps.length !== 2 || slow.taps.some(Boolean)) problems.push(`slow taps: canceled=${JSON.stringify(slow.taps)}, expected [false,false]`)
      if (slow.clicks !== 2) problems.push(`slow taps: ${slow.clicks} clicks, expected 2`)
      if (current && (!quick.current || !slow.current)) problems.push('The second tap did not hit the current conversation')
      outcome.places.push({ where, problems, ok: !problems.length })
      await sleep(900)
    }
    await page.touchscreen.tap(...await page.locator('.phone-toc-btn').boundingBox().then(b => [b.x + b.width / 2, b.y + b.height / 2]))
    await sleep(900)
    await expect('Settings, in Working', '.doc-panel-tab--gear')
    await page.locator('.doc-panel .prefs-segment', { hasText: 'Conversational' }).click()
    // The index view and the chat look are separate. The picker and Add
    // controls below belong to Roomy, even when the index is Conversational.
    const roomy = page.locator('[aria-label="Chats"] button', { hasText: 'Roomy' })
    if (!await roomy.isVisible()) await page.getByText('Appearance', { exact: true }).first().tap()
    await roomy.tap()
    await page.waitForSelector('.conv-picker-trigger'); await page.touchscreen.tap(8, 300); await sleep(900)
    // The current conversation covers the bubble. Find is just below it.
    // Neither second tap may start a new agent.
    const problems = []
    let starts = 0
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/api/agents/mint')) starts++
    })
    await expect('the current conversation, in Roomy', '.conv-picker-trigger', true)
    for (const gap of [150, 1000]) {
      const { taps, clicks } = await tapTwice('.conv-picker-trigger', gap, true)
      if (taps.length !== 2 || taps.some(Boolean) || clicks !== 2) problems.push(`${gap} ms: canceled=${JSON.stringify(taps)}, clicks=${clicks}, expected two native taps`)
      const find = page.locator('.conv-agent-popover input[type="search"]:focus')
      if (starts || !await find.isVisible()) {
        problems.push(`${gap} ms: Find focused=${await find.isVisible()}, New Chat requests=${starts}`)
        break
      }
      if (!await find.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16 && visualViewport.scale === 1)) problems.push('Find allowed focus zoom')
      await page.keyboard.press('Escape')
      await page.locator('.conv-agent-popover').waitFor({ state: 'hidden' })
      await sleep(900)
    }
    outcome.places.push({ where: 'Find, in Roomy', problems, ok: !problems.length })
    await expect('the add button beside the draft, in Roomy', '.conv-add-btn')
  } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
  outcome.ok = !outcome.error && outcome.places.length === 4 && outcome.places.every(place => place.ok)
  if (!outcome.ok) await report.evidence(name, reader, null)
  report.step(outcome)
  await reader.close()
  // It's saved to the reader's account, and the steps after this one are about Working.
  await saveSettings(origin, READER.id, { 'conversational-tlda-trial': false })
}
