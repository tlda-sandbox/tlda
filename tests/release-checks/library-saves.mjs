// Saving a drawing to the Library, opening its SVG by its own link, and
// placing it in a paper must work reliably at laptop and iPad sizes.
import { createDocument } from './app-copy.mjs'
import * as holdsStill from './chat-holds-still.mjs'
import { SCREENS } from './reader.mjs'

export const id = 'library'
export const title = 'Saving to the Library recovers from a dropped connection'
export const screens = ['laptop', 'ipad']
export const SETTINGS = { standard: holdsStill.SETTINGS.standard }

export async function prepare({ copy }) {
  const project = await createDocument(copy.origin, 'library-paper')
  return { project, close: () => {} }
}

export async function run({ browser, browserOrigin: origin, project, screen, report, only = '' }) {
  await savingRecoversFromDroppedConnection({ browser, origin, project, screen, report, only })
}

async function savingRecoversFromDroppedConnection({ browser, origin, project, screen, report, only }) {
  const name = 'saving a drawing to the Library does not stay stuck on Saving when the connection stalls'
  if (only && !name.includes(only)) return
  const context = await browser.newContext(SCREENS[screen].context)
  const page = await context.newPage()
  const outcome = { name, places: [] }
  try {
    const problems = []
    await page.goto(`${origin}/?project=${encodeURIComponent(project)}&pw=1&name=reader`, { waitUntil: 'load' })
    await page.waitForTimeout(2500)

    // Draw a rectangle so the Library capture pill appears
    await page.keyboard.press('r')
    await page.mouse.move(260, 260)
    await page.mouse.down()
    await page.mouse.move(400, 350)
    await page.mouse.up()
    await page.waitForTimeout(500)

    const saveBtn = page.locator('.tlda-lib-cap-btn--primary')
    await saveBtn.waitFor({ state: 'visible', timeout: 15_000 })

    // 1. Normal save succeeds and clears Saving…
    await saveBtn.click()
    await page.waitForFunction(() => {
      const b = document.querySelector('.tlda-lib-cap-btn--primary')
      return b && !b.disabled && !b.textContent?.includes('Saving')
    }, { timeout: 25_000 })

    // 2. Stalled/dropped connection must time out and clear Saving… instead of hanging forever
    const capturePattern = `**/api/projects/${encodeURIComponent(project)}/library/capture`
    let releaseHang
    const hangPromise = new Promise(resolve => { releaseHang = resolve })
    await page.route(capturePattern, async route => {
      await hangPromise
      await route.abort('timedout').catch(() => {})
    })
    try {
      await saveBtn.click()
      await page.waitForTimeout(300)
      const during = await saveBtn.textContent()
      if (!during?.includes('Saving')) {
        problems.push(`expected Saving… while request is in flight, saw ${JSON.stringify(during)}`)
      }
      try {
        await page.waitForFunction(() => {
          const b = document.querySelector('.tlda-lib-cap-btn--primary')
          return b && !b.disabled && !b.textContent?.includes('Saving')
        }, { timeout: 30_000 })
      } catch {
        problems.push('button stayed stuck on Saving… for 30s when the connection stalled')
      }
      const toast = await page.locator('.tlda-lib-cap-toast-text').textContent().catch(() => '')
      if (!/not saved/i.test(toast || '')) {
        problems.push(`expected "Not saved" error toast, saw ${JSON.stringify(toast)}`)
      }
    } finally {
      releaseHang()
      await page.unroute(capturePattern)
    }

    outcome.ok = problems.length === 0
    if (problems.length) outcome.message = problems.join('; ')
  } catch (error) {
    outcome.ok = false
    outcome.message = error?.message || String(error)
  } finally {
    await context.close().catch(() => {})
    report.step(outcome)
  }
}
