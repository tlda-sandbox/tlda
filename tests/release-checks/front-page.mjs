// tlda's front page, the list of projects, has the same chat, dictation and
// settings as a document, so they have to pass the same steps there.
import { createDocument, drawChats } from './app-copy.mjs'
import * as doesWhatYouAsk from './chat-does-what-you-ask.mjs'
import * as holdsStill from './chat-holds-still.mjs'
import * as staysAtTheEnd from './chat-stays-at-the-end.mjs'
import * as dictation from './dictation.mjs'
import * as doubleTapZoom from './double-tap-zoom.mjs'
import { HELPER, OTHER_HELPER, READER } from './people.mjs'
import { Reader } from './reader.mjs'
import * as settingsStayPut from './settings-stay-put.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export const id = 'front'
export const title = 'Chat, dictation and settings work on the front page as they do in a document'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: holdsStill.SETTINGS.standard }

export async function prepare(options) {
  // Enough projects for the page to scroll. With only one, it goes straight to that.
  for (const room of ['kitchen', 'shed', 'cellar', 'attic', 'porch', 'garage', 'pantry', 'study']) await createDocument(options.copy.origin, `${room}-notes`)
  const prepared = await doesWhatYouAsk.prepare(options)
  // A new device opens on the reader's last recipient.
  await prepared.people.readerSays(prepared.people.passage().text)
  return prepared
}

// These change a panel on a canvas, which this page doesn't have, or are about
// the server and not the page.
const skip = ['pointing a chat at someone else', 'a name dropped on a chat', 'you switch to another chat', 'another device', 'new chats start']

const until = async (check, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 100))) if (await check()) return true; return false }

export async function run(options) {
  await topMenus(options)
  // The menus check sends to beekeeper. The next fresh devices need
  // the long history with gardener, even if someone else replied last.
  await options.people.readerSays(options.people.passage().text)
  await doubleTapZoom.run(options)
  await drawnEachWay(options)
  await drawChats(options.origin, READER.id, 'compact')
  for (const check of [doesWhatYouAsk, staysAtTheEnd, holdsStill]) await check.run({ ...options, place: 'the front page', skip })
  await drawChats(options.origin, READER.id, null)
  for (const check of [dictation, settingsStayPut]) await check.run({ ...options, place: 'the front page', skip })
  if (options.screen === 'laptop') await scrolling(options)
  if (options.screen === 'iphone') await textFieldsKeepUnzoomedFloorOnIphone(options)
}

// #13054230: “the menus you get clicking buttons like tgat stsrt under them vs popping over them”
// Record the button before pressing it. The table-of-contents button goes
// away when the panel opens, so its absence alone proves nothing.
async function topMenus({ browser, browserOrigin: origin, origin: server, project, people, screen, report, only = '' }) {
  const name = 'the menus at the top cover the buttons that opened them'
  if (!name.includes(only)) return
  const outcome = { name, places: [] }
  await drawChats(server, READER.id, 'roomy')
  try {
    for (const place of ['the front page', 'a document']) {
      const reader = await Reader.open({ browser, origin, project, screen, seat: 'menus', mode: 'quiet', place })
      const { page, touch } = reader
      const problems = []
      try {
        const covers = async (label, button, menu) => {
          const before = await page.locator(button).first().boundingBox()
          if (!before) throw new Error(`${label} had no visible button in ${place}`)
          await reader.press(button)
          const opened = page.locator(menu).first()
          await opened.waitFor()
          const { x, y, width, height } = before
          const after = await opened.boundingBox()
          const hit = await opened.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [x + width / 2, y + height / 2])
          if (!hit || after.x > x + 1 || after.y > y + 1 || after.x + after.width < x + width - 1 || after.y + after.height < y + height - 1) {
            problems.push(`${label} opened at ${JSON.stringify(after)} over a button at ${JSON.stringify(before)}, hit at center: ${hit}`)
          }
          return opened
        }
        const chat = page.locator('.fleet-chat-shape--roomy:visible').first()
        const frame = await chat.evaluate(el => {
          const css = getComputedStyle(el)
          return css.borderTopWidth === '0px' ? '' : css.borderTopColor
        })
        if (frame && frame !== 'rgba(0, 0, 0, 0)') problems.push(`Roomy chat has a visible ${frame} frame`)
        const gap = await chat.evaluate(el => el.querySelector('.fleet-chat-log-anchored').getBoundingClientRect().top - el.getBoundingClientRect().top)
        if (Math.abs(gap) > 1) problems.push(`The log starts ${gap}px below the chat`)
        const button = '.fleet-chat-shape--roomy:visible .conv-picker-trigger'
        const checkName = async expected => {
          const seen = await chat.locator('textarea:visible').last().getAttribute('placeholder')
          if (seen !== 'Message ' + expected) problems.push(`The placeholder was “${seen}” while addressing ${expected}`)
          const trigger = chat.locator('.conv-picker-trigger')
          if (await trigger.textContent() || await trigger.evaluate(el => el.offsetWidth > 39)) problems.push('Conversations grew beyond the bubble')
        }
        await checkName(HELPER.name)
        await chat.evaluate(el => {
          const first = new MutationObserver(() => {
            const list = el.querySelector('.conv-agent-list')
            if (!list) return
            first.disconnect()
            const menu = list.closest('.conv-agent-popover')
            const expected = Math.min(296, menu.offsetParent.clientWidth - 32, innerWidth - 32)
            const widths = new Set()
            const sizes = new ResizeObserver(() => widths.add(menu.offsetWidth))
            sizes.observe(menu)
            window.pickerWidths = () => {
              sizes.disconnect()
              return { expected, seen: [...widths] }
            }
            requestAnimationFrame(() => { window.firstPickerName = menu.querySelector('.conv-contact .conv-popover-item-title')?.textContent || '' })
          })
          first.observe(el, { childList: true, subtree: true })
        })
        const menu = await covers('Conversations', button, '.conv-agent-popover')
        if (await menu.locator('input:focus').count()) problems.push('Find took focus on opening')
        await page.waitForFunction(() => window.firstPickerName != null, null, { timeout: 3000 })
        const first = await page.evaluate(() => window.firstPickerName)
        if (first !== HELPER.name) problems.push(`Conversations opened with “${first}” instead of ${HELPER.name}`)
        // Allow time for the contacts and Inbox subscriptions to reply.
        await sleep(2000)
        const { expected, seen } = await page.evaluate(() => window.pickerWidths())
        if (seen.length !== 1 || seen[0] !== expected) problems.push(`Conversations was ${seen.join(' then ')}px wide, expected ${expected}px throughout`)
        await page.keyboard.press('Escape')
        await menu.waitFor({ state: 'hidden' })
        await reader.press(button)
        await menu.waitFor()
        const { width, height } = page.viewportSize()
        if (touch) await page.touchscreen.tap(width - 12, height / 2)
        else await page.mouse.click(width - 12, height / 2)
        await menu.waitFor({ state: 'hidden' })
        if (place === 'a document') {
          // Keep reading the gardener, but change where Send goes.
          const start = await people.helperSays('How are the hives?')
          await page.evaluate(id => {
            const editor = window.__tldraw_editor__
            const chat = editor.getShape(window.__checksPanel.id)
            editor.updateShape({ id: chat.id, type: chat.type, meta: { sendTargets: [id] } })
            if (editor.getShape(chat.id).meta.sendTargets?.[0] !== id) throw new Error('The panel did not take the new Send address')
          }, OTHER_HELPER.id)
          await reader.settle()
          const field = chat.locator('textarea:visible').last()
          const message = 'Honey from the south hives'
          await checkName(OTHER_HELPER.name)
          await reader.press(button)
          const recipient = await menu.locator('.conv-contact .conv-popover-item-title').first().innerText()
          if (recipient !== OTHER_HELPER.name) problems.push(`First name was ${recipient} after addressing ${OTHER_HELPER.name}`)
          await page.keyboard.press('Escape')
          await menu.waitFor({ state: 'hidden' })
          await field.fill(message)
          await reader.press('.fleet-chat-shape--roomy:visible .conv-send-btn')
          await until(async () => (await people.storedFromReader(message)).length > 0)
          const end = await people.helperSays('The flowers are open.')
          const response = await fetch(`${server}/api/events/range?type=chat&start=${start}&end=${end}`)
          const { events } = await response.json()
          const sent = events.filter(event => event.from === READER.id && event.text === message)
          if (sent.length !== 1 || sent[0].recipients?.length !== 1 || sent[0].recipients[0] !== OTHER_HELPER.id) {
            problems.push(`Expected one message to ${OTHER_HELPER.id}, the server recorded ${JSON.stringify(sent.map(event => event.recipients))}`)
          }
          await field.blur()
        }
        const settings = await covers('☰', '.phone-toc-btn:visible', '.doc-panel-open')
        const gapBelow = await settings.evaluate(el => innerHeight - el.getBoundingClientRect().bottom)
        if (Math.abs(gapBelow) > 1) problems.push(`Settings ends ${gapBelow} px above the bottom`)
      } catch (error) { problems.push(error.message.slice(0, 700)) }
      if (problems.length) await report.evidence(name + ' in ' + place, reader, problems)
      outcome.places.push({ where: place, problems, ok: !problems.length })
      await reader.close()
    }
  } finally { await drawChats(server, READER.id, null) }
  outcome.ok = outcome.places.every(place => place.ok)
  report.step(outcome)
}

async function textFieldsKeepUnzoomedFloorOnIphone({ browser, origin: server, browserOrigin: origin, project, screen, report, only = '' }) {
  const name = 'iPhone text fields keep an unzoomed 16px layout font size while matching chat size and preserving pinch-zoom'
  if (!name.includes(only)) return
  // Compact scales the box down around a 16px field.
  await drawChats(server, READER.id, 'compact')
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'zoom-check', mode: 'normal', place: 'the front page' })
  const { page } = reader, outcome = { name, places: [] }
  try {
    const problems = []
    const viewportMeta = await page.evaluate(() => document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '')
    if (/maximum-scale\s*=\s*1(\.0+)?\b|user-scalable\s*=\s*(no|0)\b/i.test(viewportMeta)) {
      problems.push(`viewport meta disables pinch-zoom: ${viewportMeta}`)
    }

    const inspectFields = async (modeLabel) => {
      const readings = await page.evaluate(() => {
        const cssZoomChain = (el) => {
          let z = 1
          for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
            const cz = Number.parseFloat(getComputedStyle(cur).zoom || '1')
            if (Number.isFinite(cz) && cz > 0) z *= cz
          }
          return z
        }
        const results = []
        const nodes = document.querySelectorAll('textarea, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="file"]), select')
        for (const el of nodes) {
          const st = getComputedStyle(el)
          const r = el.getBoundingClientRect()
          if (st.display === 'none' || st.visibility === 'hidden' || r.width === 0 || r.height === 0) continue
          const fs = Number.parseFloat(st.fontSize || '0')
          const z = cssZoomChain(el)
          results.push({
            tag: el.tagName.toLowerCase(),
            cls: String(el.className || '').slice(0, 60),
            fontSize: Math.round(fs * 100) / 100,
            cssZoom: Math.round(z * 1000) / 1000,
            zoomedLayoutFontSize: Math.round(fs * z * 100) / 100,
          })
        }
        return results
      })
      for (const r of readings) {
        if (r.zoomedLayoutFontSize < 15.9) {
          problems.push(`${modeLabel} ${r.tag}.${r.cls} layout font*zoom=${r.zoomedLayoutFontSize}px (fontSize=${r.fontSize}px, cssZoom=${r.cssZoom}) < 16px`)
        }
      }
      const composer = page.locator('textarea.tlda-composer-field').first()
      if (await composer.count() > 0) {
        // Settings covers the box, as in a paper; a press beside it closes it.
        if (await page.locator('.doc-panel-open').count()) { await page.touchscreen.tap(6, 300); await sleep(500) }
        await composer.click()
        await sleep(200)
        const vvScale = await page.evaluate(() => window.visualViewport?.scale ?? 1)
        if (vvScale > 1.01) problems.push(`${modeLabel} composer focus zoomed visualViewport to scale=${vvScale}`)
      }
    }

    // Check Working mode + Settings open + Working composer transform visual scaling alignment
    await inspectFields('working')
    // Type a «ref» token so InputHighlightUnderlay mounts, then verify host, textarea, and underlay stay aligned
    const workingComposer = page.locator('.fleet-composer-scale-inner textarea.tlda-composer-field').first()
    await workingComposer.fill('Check «ref» alignment')
    await sleep(150)
    const scaleCheck = await page.evaluate(() => {
      const host = document.querySelector('.fleet-composer-scale-host')
      const inner = document.querySelector('.fleet-composer-scale-inner')
      const ta = document.querySelector('.fleet-composer-scale-inner textarea.tlda-composer-field')
      const underlay = document.querySelector('.fleet-composer-scale-inner .fleet-chat-input-underlay')
      if (!host || !inner || !ta || !underlay) {
        return { present: false, hasHost: !!host, hasInner: !!inner, hasTa: !!ta, hasUnderlay: !!underlay }
      }
      const hr = host.getBoundingClientRect()
      const tr = ta.getBoundingClientRect()
      const ur = underlay.getBoundingClientRect()
      return {
        present: true,
        hostW: Math.round(hr.width),
        taW: Math.round(tr.width),
        underlayW: Math.round(ur.width),
        hostH: Math.round(hr.height),
        taH: Math.round(tr.height),
        underlayH: Math.round(ur.height),
        taFontSize: Number.parseFloat(getComputedStyle(ta).fontSize),
        taZoom: Number.parseFloat(getComputedStyle(ta).zoom || '1'),
      }
    })
    await workingComposer.fill('')
    if (!scaleCheck.present) {
      problems.push(`Working composer scale wrapper missing: ${JSON.stringify(scaleCheck)}`)
    } else {
      if (Math.abs(scaleCheck.taW - scaleCheck.hostW) > 3) problems.push(`Working composer scaled width drifted: ta=${scaleCheck.taW} vs host=${scaleCheck.hostW}`)
      if (Math.abs(scaleCheck.taW - scaleCheck.underlayW) > 1 || Math.abs(scaleCheck.taH - scaleCheck.underlayH) > 1) {
        problems.push(`Working composer highlight underlay misaligned: ta=${scaleCheck.taW}x${scaleCheck.taH} vs underlay=${scaleCheck.underlayW}x${scaleCheck.underlayH}`)
      }
      if (Math.abs(scaleCheck.taH - scaleCheck.hostH) > 3) problems.push(`Working composer host height gap: host=${scaleCheck.hostH} vs ta=${scaleCheck.taH}`)
    }

    await page.click('.phone-toc-btn')
    await sleep(300)
    await inspectFields('working-settings')

    outcome.places.push({ where: 'on iPhone', problems, ok: !problems.length })
  } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
  outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
  if (!outcome.ok) await report.evidence(name, reader, null)
  report.step(outcome)
  await reader.close()
  await drawChats(server, READER.id, null)
}

async function scrolling({ browser, browserOrigin: origin, project, screen, report, only = '' }) {
  const name = 'scrolling moves the chat or the list, whichever the pointer is over'
  if (!name.includes(only)) return
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'scroller', mode: 'normal', place: 'the front page' })
  const { page } = reader, outcome = { name, places: [] }
  const look = () => page.evaluate(() => {
    const row = [...document.querySelectorAll('input.picker-search')].at(-1).getBoundingClientRect(), chat = window.__painted.panel().getBoundingClientRect()
    return { list: row.top, chat: Object.fromEntries(window.__painted.visibleMarks().map(({ mark, top }) => [mark, top])), over: { chat: [chat.left + chat.width / 2, chat.top + chat.height / 2], list: [row.left + row.width / 2, Math.min(innerHeight - 60, row.bottom + 150)] } }
  })
  const went = (before, after) => { const by = Object.keys(after.chat).filter(mark => mark in before.chat).map(mark => after.chat[mark] - before.chat[mark]).sort((a, b) => a - b); return { chat: Math.round(by[by.length >> 1] ?? NaN), list: Math.round(after.list - before.list) } }
  try {
    const problems = []
    await page.mouse.move(...(await look()).over.chat); await page.mouse.wheel(0, -300); await sleep(1000)
    for (const [spot, other, by] of [['chat', 'list', -120], ['list', 'chat', 100], ['chat', 'list', 120], ['chat', 'list', -90], ['list', 'chat', -100]]) {
      await page.mouse.move(...(await look()).over[spot]); await sleep(600)
      const before = await look(); await page.mouse.wheel(0, by); await sleep(700); const moved = went(before, await look())
      if (Math.abs(moved[spot] + by) > 6) problems.push(`scrolling ${by} px over the ${spot} moved it ${-moved[spot]}`)
      if (Math.abs(moved[other]) > 2) problems.push(`scrolling over the ${spot} moved the ${other}`)
    }
    outcome.places.push({ where: 'on the page', problems, ok: !problems.length })
  } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
  outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
  if (!outcome.ok) await report.evidence(name, reader, await look().catch(() => null))
  report.step(outcome)
  await reader.close()
}

// Changing how chats are drawn, in Settings, changes nothing you were doing.
async function drawnEachWay({ browser, browserOrigin: origin, project, screen, people, report, only = '' }) {
  const name = 'switching between Compact and Roomy keeps your place and a half-written message'
  if (!name.includes(only)) return
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'each-way', mode: 'normal', place: 'the front page' })
  const { page, touch } = reader, outcome = { name, places: [] }
  const press = async locator => { if (touch) await locator.tap(); else await locator.click() }
  try {
    const problems = []
    const field = page.locator('.fleet-chat-shape:visible textarea').last()
    const draft = `${people.passage(1).text} half a thou`
    await field.fill(draft)
    await reader.scroll(-900); await reader.settle()
    // The message being read: the one a third of the way down.
    const place = await page.evaluate(() => {
      const log = window.__painted.panel().getBoundingClientRect(), at = log.top + log.height / 3
      const messages = [...document.querySelectorAll('.fleet-chat-log .chat-line')].map(item => ({ item, box: item.getBoundingClientRect() }))
        .filter(({ item, box }) => box.height && /[qz]\d{5}/.test(item.textContent) && box.bottom > log.top && box.top < log.bottom)
      const read = messages.find(({ box }) => box.bottom > at) ?? messages.at(-1)
      return read && read.item.textContent.match(/[qz]\d{5}/)[0]
    })
    if (!place) throw new Error('no message was on screen after scrolling up')
    const shows = mark => page.evaluate(mark => {
      const log = window.__painted.panel().getBoundingClientRect()
      const message = [...document.querySelectorAll('.fleet-chat-log .chat-line')].find(item => item.textContent.includes(mark))?.getBoundingClientRect()
      return !!message && message.bottom > log.top && message.top < log.bottom
    }, mark)
    const roomy = () => page.locator('.fleet-chat-shape--roomy:visible').count()
    const segment = look => page.locator('[aria-label="Chats"] button', { hasText: look })
    await press(page.locator('.phone-toc-btn').first()); await until(async () => await page.locator('.doc-panel-open').count())
    if (!await segment('Roomy').isVisible().catch(() => false)) await press(page.getByText('Appearance', { exact: true }).first())
    for (const look of ['Roomy', 'Compact', 'Roomy']) {
      await press(segment(look))
      if (!await until(async () => !!await roomy() === (look === 'Roomy'), 3000)) { problems.push(`pressing ${look} did not change the chat`); break }
      await sleep(1000)
      if (await field.inputValue() !== draft) problems.push(`in ${look} the message box holds “${(await field.inputValue()).slice(0, 60)}”`)
      if (!await shows(place)) problems.push(`in ${look} the message you were reading went off the screen`)
    }
    outcome.places.push({ where: 'on the front page', problems, ok: !problems.length })
  } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
  outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
  if (!outcome.ok) await report.evidence(name, reader, null)
  report.step(outcome)
  await reader.close()
}
