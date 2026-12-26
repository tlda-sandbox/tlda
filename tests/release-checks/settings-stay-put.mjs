// A setting stays the way you left it, until you change it.
//
// On Dec 19 the text size kept changing by itself on an iPad, as if another
// device were setting it, and new chats ignored how they had been set to start.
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

export const id = 'settings'
export const title = 'A setting stays the way you left it'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }

export async function prepare({ copy, appDir, dir }) {
  const project = await createDocument(copy.origin)
  const people = await openPeople({ origin: copy.origin, appDir, dir })
  for (let i = 0; i < 4; i++) await people.helperSays(people.passagesOf(2).text)
  return { project, people, network: copy.network, close: () => people.close() }
}

// Runs in the page: the size of the text in this window's chat.
const chatSize = () => {
  const chat = document.querySelector('.fleet-chat-shape')
  return chat ? parseFloat(getComputedStyle(chat).getPropertyValue('--fleet-base-font')) || null : null
}

export async function run({ browser, browserOrigin: origin, project, people, network, screen, report, only = '', place = 'a document', skip = [] }) {
  const front = place === 'the front page' // where Settings is a drawer of its own
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const pageErrors = []
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
  /** A device of its own: each has its own storage, as a laptop and an iPad do. */
  const device = async () => {
    const context = await browser.newContext(contextOptions)
    await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
    // From before the first paint: every size the chat's text is ever drawn at.
    await context.addInitScript(`(() => {
      const size = ${chatSize}
      const seen = window.__checksSizes = []
      const look = () => { const now = document.body && size(); if (now && seen.at(-1)?.size !== now) seen.push({ at: Math.round(performance.now()), size: now }); requestAnimationFrame(look) }
      requestAnimationFrame(look)
    })()`)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
    await page.goto(front ? `${origin}/?name=reader` : `${origin}/?project=${project}&name=reader${screen === 'iphone' ? '' : '&fleetLayout=both-margins'}`)
    await ready(page)
    if (screen !== 'iphone' && !front) { await page.goto(`${origin}/?project=${project}&name=reader`); await ready(page) }
    return page
  }
  const ready = async page => {
    if (!front) await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    if (!await until(() => page.evaluate(chatSize), 20_000)) throw new Error('no chat appeared')
    await sleep(2500)
  }
  const reload = async page => { await page.reload(); await ready(page) }

  const openSettings = async (page, section) => {
    const tab = page.locator('.doc-panel-tab[aria-label="Settings"]')
    if (front) { if (!await page.locator('.index-settings-drawer:visible').count()) { await press(page.locator('button[aria-label="Settings"]:visible').first()); await sleep(600) } }
    else {
    // The closed drawer stays in the page out of sight; its button shows only while it is closed.
    const opener = page.locator('.phone-toc-btn:visible')
    if (await opener.count()) { await press(opener.first()); await sleep(600) }
    await press(tab); await sleep(300)
    }
    const toggle = page.locator(`.prefs-section-toggle[aria-controls="prefs-section-${section}"]`)
    if (await toggle.getAttribute('aria-expanded') !== 'true') { await press(toggle); await sleep(300) }
  }
  const closeSettings = async page => {
    if (front) { if (await page.locator('.index-settings-drawer:visible').count()) { await press(page.locator('button[aria-label="Settings"]:visible').first()); await sleep(500) } return }
    if (await page.locator('.phone-toc-btn:visible').count()) return
    const { width, height } = page.viewportSize()
    if (touch) await page.touchscreen.tap(width * 0.05, height * 0.6); else await page.mouse.click(width * 0.35, height * 0.97)
    await sleep(500)
  }
  const chooseSize = async (page, size) => {
    await openSettings(page, 'appearance')
    await page.locator('select[aria-label="Font size"]').selectOption(String(size))
    await closeSettings(page)
    if (!await until(async () => await page.evaluate(chatSize) === size, 3000)) throw new Error(`choosing ${size} px in Settings left the chat at ${await page.evaluate(chatSize)} px`)
    await sleep(1000)
  }
  const shownSize = async page => { await openSettings(page, 'appearance'); const value = Number(await page.locator('select[aria-label="Font size"]').inputValue()); await closeSettings(page); return value }
  /** What is wrong with the text size, in the chat and in Settings. */
  const wrongSize = async (page, wanted, when) => {
    const [drawn, shown] = [await page.evaluate(chatSize), await shownSize(page)]
    return [...drawn !== wanted ? [`${when}, the chat’s text was ${drawn} px and not ${wanted}`] : [], ...shown !== wanted ? [`${when}, Settings said ${shown} px and not ${wanted}`] : []]
  }

  const page = await device()
  const others = []
  const step = async (name, body) => {
    if (!name.includes(only) || skip.some(words => name.includes(words))) return
    const outcome = { name, places: [] }
    try {
      const problems = await body()
      outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) await report.evidence(name, { page }, await page.evaluate(() => window.__checksSizes).catch(() => null))
    report.step(outcome)
    network.restore()
    for (const other of others.splice(0)) await other.context().close()
    await closeSettings(page).catch(() => {})
  }

  await step('the text size you choose is still there after a reload', async () => {
    await chooseSize(page, 20)
    await reload(page)
    return wrongSize(page, 20, 'after a reload')
  })

  await step('the text doesn’t change size as the page opens', async () => {
    await chooseSize(page, 22)
    await reload(page)
    const sizes = await page.evaluate(() => window.__checksSizes)
    return sizes.length > 1 ? [`it was drawn at ${sizes.map(item => `${item.size} px`).join(', then ')}`] : []
  })

  await step('nothing changes the text size while you do other things', async () => {
    await chooseSize(page, 17)
    await page.evaluate(() => { window.__checksSizes.length = 0 })
    await openSettings(page, 'appearance'); await closeSettings(page)
    await page.keyboard.type('24'); await page.keyboard.press('Enter') // on Dec 19 a hidden box in Settings took typing meant for elsewhere
    await people.helperSays(people.passagesOf(2).text)
    network.cut(); await sleep(3000); network.restore(); await sleep(6000)
    const sizes = await page.evaluate(() => window.__checksSizes.map(item => item.size))
    return [...sizes.some(size => size !== 17) ? [`it went ${sizes.map(size => `${size} px`).join(', then ')}`] : [], ...await wrongSize(page, 17, 'afterwards')]
  })

  await step('changing something else on another device leaves your text size alone', async () => {
    await chooseSize(page, 14)
    const other = await device(); others.push(other) // open since before you chose, as a laptop left on is
    await chooseSize(page, 21)
    await openSettings(other, 'appearance')
    const focus = other.locator('[role="group"][aria-label="Focus"] button[aria-pressed="false"]').first()
    await press(focus); await sleep(1500)
    // This window reads the settings again whenever its connection comes back.
    network.cut(); await sleep(3000); network.restore(); await sleep(8000)
    const left = await wrongSize(page, 21, 'after the other device changed its Focus setting, without this one being touched')
    if (left.length) return left
    await reload(page)
    return wrongSize(page, 21, 'after the other device changed its Focus setting and this one reloaded')
  })

  await step('new chats start the way you chose', async () => {
    const wanted = { 'dm-chat': 'chat', 'dm-quiet': 'quiet' }
    const problems = []
    for (const [choice, mode] of Object.entries(wanted)) {
      await openSettings(page, 'chat-activity')
      await page.locator('select[aria-label="New chats default"]').selectOption(choice)
      await closeSettings(page); await sleep(1000)
      const fresh = await device(); others.push(fresh)
      const modes = await fresh.evaluate(() => {
        const mine = localStorage.getItem('tlda-device-id')
        return window.__tldraw_editor__.getCurrentPageShapes().filter(shape => shape.type === 'fleet-chat' && shape.props.deviceId === mine && !shape.meta?.homeMessage).map(shape => shape.props.trafficMode)
      })
      if (!modes.length) throw new Error('a new device got no chats')
      const label = choice === 'dm-chat' ? 'Chat only' : 'DM (tools hidden)'
      if (modes.some(item => item !== mode)) problems.push(`with “${label}” chosen, new chats started as ${modes.join(', ')}`)
    }
    return problems
  })

  await step('the theme you choose is still there after a reload', async () => {
    // By what is painted: the front page has no canvas to ask.
    const look = () => page.evaluate(() => ({ dark: (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) ?? [255]).slice(0, 3).every(part => part < 110) || !!document.querySelector('.tl-theme__dark'), theme: document.querySelector('select[aria-label="Theme"]')?.value }))
    await openSettings(page, 'appearance')
    await press(page.locator('[role="group"][aria-label="Color scheme"] button', { hasText: /^Dark$/ }))
    const themes = page.locator('select[aria-label="Theme"]')
    const other = await themes.evaluate(select => [...select.options].map(option => option.value).find(value => value !== select.value))
    await themes.selectOption(other); await sleep(1500)
    const chosen = await look()
    if (!chosen.dark) return ['choosing Dark didn’t make it dark']
    await closeSettings(page); await reload(page)
    await openSettings(page, 'appearance')
    const after = await look()
    return [...!after.dark ? ['after a reload it was light again'] : [], ...after.theme !== chosen.theme ? [`after a reload the theme was ${after.theme} and not ${chosen.theme}`] : []]
  })

  report.page([{ pageErrors, notes: [] }])
  await page.context().close()
}
