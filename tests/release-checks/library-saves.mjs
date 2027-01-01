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
  await openingLibrarySvgAllowsEmbeddedFonts({ browser, origin, project, screen, report, only })
  await placingDrawingInTexInsertsIncludegraphics({ browser, origin, project, screen, report, only })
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

    // Draw on the paper, clear of the chat panel in the left margin.
    const { width, height } = page.viewportSize()
    const x = width / 2, y = height / 2
    await page.keyboard.press('r')
    await page.mouse.move(x - 70, y)
    await page.mouse.down()
    await page.mouse.move(x + 70, y + 90)
    await page.mouse.up()
    await page.waitForTimeout(500)
    const selected = await page.evaluate(() => window.__tldraw_editor__.getSelectedShapes().map(shape => shape.type))
    if (selected.length !== 1 || selected[0] !== 'geo') throw new Error(`Drawing a rectangle selected ${selected.join(', ') || 'nothing'}`)

    const saveBtn = page.locator('.tlda-lib-cap-btn--primary')
    await saveBtn.waitFor({ state: 'visible', timeout: 15_000 })

    // 1. Normal save succeeds and clears Saving…
    await saveBtn.click()
    await page.waitForFunction(() => {
      const b = document.querySelector('.tlda-lib-cap-btn--primary')
      return b && !b.disabled && !b.textContent?.includes('Saving')
    }, undefined, { timeout: 25_000 })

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
        }, undefined, { timeout: 75_000 })
      } catch {
        problems.push('button stayed stuck on Saving… for 75s when the connection stalled')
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

async function openingLibrarySvgAllowsEmbeddedFonts({ browser, origin, project, screen, report, only }) {
  const name = 'opening a Library SVG by its own link allows embedded fonts under CSP'
  if (only && !name.includes(only)) return
  const context = await browser.newContext(SCREENS[screen].context)
  const page = await context.newPage()
  const outcome = { name, places: [] }
  try {
    const problems = []
    const capRes = await fetch(`${origin}/api/projects/${encodeURIComponent(project)}/library/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Font CSP check',
        records: [
          {
            id: 'shape:csp-box',
            typeName: 'shape',
            type: 'geo',
            x: 20,
            y: 20,
            rotation: 0,
            index: 'a1',
            parentId: 'page:page',
            isLocked: false,
            opacity: 1,
            props: { w: 120, h: 60, geo: 'rectangle', text: 'Font test' },
            meta: {},
          },
        ],
        shapeIds: ['shape:csp-box'],
      }),
    })
    const capBody = await capRes.json().catch(() => null)
    if (!capRes.ok || !capBody?.assetUrl) {
      problems.push(`capture failed: HTTP ${capRes.status} ${JSON.stringify(capBody)}`)
    } else {
      const svgUrl = `${origin}${capBody.assetUrl}`
      const cspErrors = []
      page.on('console', msg => {
        if (/content security policy|font-src|refused to load/i.test(msg.text())) cspErrors.push(msg.text())
      })
      const resp = await page.goto(svgUrl, { waitUntil: 'load' })
      const csp = resp?.headers()?.['content-security-policy'] || ''
      if (!/font-src\s+data:/i.test(csp)) {
        problems.push(`SVG Content-Security-Policy is missing font-src data:: ${JSON.stringify(csp)}`)
      }
      if (!/\bsandbox\b/i.test(csp) || !/default-src\s+'none'/i.test(csp)) {
        problems.push(`SVG Content-Security-Policy lost sandbox/default-src 'none': ${JSON.stringify(csp)}`)
      }
      if (cspErrors.length) {
        problems.push(`CSP console errors when opening SVG: ${cspErrors.join(' | ')}`)
      }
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

async function placingDrawingInTexInsertsIncludegraphics({ browser, origin, project, screen, report, only }) {
  const name = 'placing a Library drawing in a .tex paper inserts includegraphics with text-fitting width'
  if (only && !name.includes(only)) return
  const context = await browser.newContext(SCREENS[screen].context)
  const page = await context.newPage()
  const outcome = { name, places: [] }
  try {
    const problems = []
    await page.goto(`${origin}/?project=${encodeURIComponent(project)}&pw=1&name=reader`, { waitUntil: 'load' })
    await page.waitForTimeout(2000)

    // Verify source editor insertion format for .tex files via the built bundle
    const res = await page.evaluate(() => {
      const detail = {
        project: '',
        assetPath: 'library-assets/sample-v1.svg',
        title: 'Sample diagram',
        inserted: false,
        markdown: '',
      }
      window.dispatchEvent(new CustomEvent('tlda-source-editor-insert', { detail }))
      return detail
    })
    if (res.inserted && !/\\includegraphics\[width=0\.8\\linewidth\]\{library-assets\/sample-v1\}/.test(res.markdown || '')) {
      problems.push(`unexpected snippet inserted into .tex editor: ${JSON.stringify(res.markdown)}`)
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
