// tlda's front page, the list of projects, has the same chat, dictation and
// settings as a document, so they have to pass the same steps there.
import { createDocument } from './app-copy.mjs'
import * as doesWhatYouAsk from './chat-does-what-you-ask.mjs'
import * as holdsStill from './chat-holds-still.mjs'
import * as staysAtTheEnd from './chat-stays-at-the-end.mjs'
import * as dictation from './dictation.mjs'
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
  // It opens a chat with whoever spoke last.
  await prepared.people.helperSays(prepared.people.passage().text)
  return prepared
}

// These change a panel on a canvas, which this page doesn't have, or are about
// the server and not the page.
const skip = ['pointing a chat at someone else', 'a name dropped on a chat', 'you switch to another chat', 'another device', 'new chats start']

export async function run(options) {
  for (const check of [doesWhatYouAsk, staysAtTheEnd, holdsStill, dictation, settingsStayPut]) await check.run({ ...options, place: 'the front page', skip })
  if (options.screen === 'laptop') await scrolling(options)
  if (options.screen === 'iphone') await textFieldsStayUnzoomedOnIphone(options)
}

async function textFieldsStayUnzoomedOnIphone({ browser, browserOrigin: origin, project, screen, report, only = '' }) {
  const name = 'focusing text fields on iPhone never triggers page auto-zoom while preserving pinch-zoom'
  if (!name.includes(only)) return
  const reader = await Reader.open({ browser, origin, project, screen, seat: 'zoom-check', mode: 'normal', place: 'the front page' })
  const { page } = reader, outcome = { name, places: [] }
  try {
    const problems = []
    // Verify viewport meta preserves user pinch-zoom accessibility (no maximum-scale / user-scalable=no).
    const viewportMeta = await page.evaluate(() => document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '')
    if (/maximum-scale\s*=\s*1(\.0+)?\b|user-scalable\s*=\s*(no|0)\b/i.test(viewportMeta)) {
      problems.push(`viewport meta disables pinch-zoom: ${viewportMeta}`)
    }

    const inspectFields = async (modeLabel) => {
      const readings = await page.evaluate(() => {
        const effectiveZoom = (el) => {
          let z = 1
          for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
            const st = getComputedStyle(cur)
            const cssZoom = Number.parseFloat(st.zoom || '1')
            if (Number.isFinite(cssZoom) && cssZoom > 0) z *= cssZoom
            if (st.transform && st.transform !== 'none') {
              const m = st.transform.match(/^matrix\(([^,]+),/)
              if (m) {
                const sx = Number.parseFloat(m[1])
                if (Number.isFinite(sx) && sx > 0) z *= sx
              }
            }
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
          const z = effectiveZoom(el)
          results.push({
            tag: el.tagName.toLowerCase(),
            cls: String(el.className || '').slice(0, 60),
            fontSize: Math.round(fs * 100) / 100,
            zoom: Math.round(z * 1000) / 1000,
            effectiveFontSize: Math.round(fs * z * 100) / 100,
          })
        }
        return results
      })
      for (const r of readings) {
        if (r.effectiveFontSize < 15.9) {
          problems.push(`${modeLabel} ${r.tag}.${r.cls} effective font size ${r.effectiveFontSize}px (fontSize=${r.fontSize}px, zoom=${r.zoom}) < 16px`)
        }
      }
      // Focus the composer textarea and confirm visualViewport.scale stays unzoomed.
      const composer = page.locator('textarea.tlda-composer-field').first()
      if (await composer.count() > 0) {
        await composer.click()
        await sleep(250)
        const vvScale = await page.evaluate(() => window.visualViewport?.scale ?? 1)
        if (vvScale > 1.01) problems.push(`${modeLabel} composer focus zoomed visualViewport to scale=${vvScale}`)
      }
    }

    // Check Working mode (with small 11px & standard 14px readability fontSize) + Settings drawer open
    await inspectFields('working')
    await page.click('.index-settings-btn')
    await sleep(300)
    await inspectFields('working-settings')

    // Switch to Conversational mode via Settings toggle and verify composer + Settings fields stay >= 16px unzoomed
    const convBtn = page.locator('.conv-settings-chat-section button:has-text("Conversational")')
    if (await convBtn.count() > 0) {
      await convBtn.click()
      await page.waitForSelector('.PickerScreen--conversational', { timeout: 10_000 })
      await sleep(300)
      await inspectFields('conversational-settings')
      await page.click('.index-settings-btn')
      await sleep(250)
      await inspectFields('conversational')
    }

    outcome.places.push({ where: 'on iPhone', problems, ok: !problems.length })
  } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
  outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
  if (!outcome.ok) await report.evidence(name, reader, null)
  report.step(outcome)
  await reader.close()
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
