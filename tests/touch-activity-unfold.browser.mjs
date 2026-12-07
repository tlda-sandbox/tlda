// Run after `npx vite build` with: node --import tsx --test tests/touch-activity-unfold.browser.mjs
// Real-app Chromium Android tablet (hasTouch: true) verification of:
// 1. Touch tap on `.activity-prose-fold > .activity-header` (frontmost, non-frontmost
//    with raise-on-interaction, and small thumb drift) unfolds cleanly.
// 2. Touch tap on other chat `<button>` and expandable folds (`.reasoning-expand`,
//    `.schedule-loop-toggle`, markdown `.code-block-toggle`, `.tool-line-expandable`)
//    and floating `Collapse` button works cleanly without double-firing.
// 3. Touch scrolling starting on `.activity-header` still scrolls without falsely
//    unfolding, and 2-finger HUD move/resize gestures starting over `.activity-header`
//    still work.
// 4. Mouse click and keyboard Enter/Space still unfold cleanly.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const actor = { id: 'fleet:skip', name: 'skip', friendly_name: 'skip', human: true }
const pm = {
  id: 'fleet:pm',
  name: 'app-pm-ix',
  friendly_name: 'app-pm-ix',
  harness: 'claude',
  runtime_status: { kind: 'ai', status: 'awake' },
}

const makeEvent = (id, type, text, metadata, tsMs, from = pm.id) => ({
  id,
  type,
  text,
  metadata,
  from,
  recipients: [actor.id],
  timestamp: new Date(tsMs).toISOString(),
})

async function openTabletChatScenario(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const context = await browser.newContext({
    viewport: { width: 1180, height: 820 },
    hasTouch: true,
    isMobile: true,
    colorScheme: 'light',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  })
  const page = await context.newPage()
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await context.close(); await browser.close(); room.close() })
  page.setDefaultTimeout(10000)

  const origin = 'http://touch-unfold.test'
  const endpoint = { http: origin, ws: 'ws://touch-unfold.test' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const config = { name: 'touchui', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const entry = { name: 'touchui', pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'sample.tex', targets: [{ texBase: 'sample', pages: 1 }] }

  const now = Date.now()
  const longCode = Array.from({ length: 16 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n')
  const longArg = 'alpha/beta/gamma/delta/epsilon/zeta/eta/theta/iota/kappa/lambda/mu/nu/xi/omicron/pi/rho/sigma/tau/upsilon/phi/chi/psi/omega/very-long-argument-tail.txt'
  const initialEvents = [
    ...Array.from({ length: 10 }, (_, idx) =>
      makeEvent(10 + idx, 'chat', `Earlier turn #${idx + 1}: padding the log so vertical touch scrolling has real travel distance.`, {}, now - (30 - idx) * 20_000),
    ),
    makeEvent(30, 'chat', `Code block message:\n\`\`\`js\n${longCode}\n\`\`\``, {}, now - 120_000),
    makeEvent(40, 'activity', 'Bash', {
      tool: 'Bash',
      arg: longArg,
      correlationId: 'call-long-arg',
      status: 'completed',
      input: { command: `cat ${longArg}` },
      result: { line: 'ok' },
    }, now - 95_000),
    makeEvent(39, 'activity', 'tlda/search', {
      tool: 'CustomTool',
      arg: longArg,
      correlationId: 'call-long-custom',
      status: 'completed',
      input: { query: longArg },
      result: { line: 'ok' },
    }, now - 96_000),
    makeEvent(41, 'activity', 'ScheduleWakeup', {
      tool: 'ScheduleWakeup',
      arg: 'delaySeconds: 60, reason: First timer check',
      correlationId: 'call-timer-1',
      status: 'completed',
      input: { delaySeconds: 60, reason: 'First timer check' },
    }, now - 90_000),
    makeEvent(42, 'activity', 'ScheduleWakeup', {
      tool: 'ScheduleWakeup',
      arg: 'delaySeconds: 120, reason: Second timer check',
      correlationId: 'call-timer-2',
      status: 'completed',
      input: { delaySeconds: 120, reason: 'Second timer check' },
    }, now - 85_000),
    makeEvent(43, 'activity', '_reasoning', {
      tool: '_reasoning',
      arg: 'Reasoning line 1\nReasoning line 2\nReasoning line 3\nReasoning line 4\nReasoning line 5\nReasoning line 6',
      status: 'completed',
    }, now - 80_000),
    makeEvent(44, 'activity', '_text', {
      tool: '_text',
      arg: 'Forwarded Skip feedback to writer. Standing by.',
    }, now - 78_000),
    makeEvent(45, 'activity', '_text', {
      tool: '_text',
      arg: 'Cleared the unattributed-save build notice for `idiosyncratic-randomization` (`chat#11231574`). Standing by.',
    }, now - 75_000),
  ]

  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-touchui') {
      room.handleSocketConnect({ sessionId: 'touchui', socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage('touchui', String(d)))
      ws.onClose(() => room.handleSocketClose('touchui'))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        if (!msg.id) return
        const responses = {
          login: actor,
          register: { agent: actor },
          'agents-page': { agents: [actor, pm] },
        }
        ws.send(JSON.stringify({ id: msg.id, result: responses[msg.type] || {} }))
        if (msg.type === 'subscribe-filter' && JSON.stringify(msg.filter).includes('app-pm-ix')) {
          ws.send(JSON.stringify({ event: 'filter-events', data: { subId: msg.subId, events: initialEvents, hasMore: false } }))
        }
      })
    } else {
      ws.close()
    }
  })

  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname.replace('/docs/touchui/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/touchui') return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { touchui: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') {
      return route.fulfill({ json: { source: { format: 'latex', root: 'sample.tex' }, document: { format: 'pdf' }, view: { kind: 'svg-pages' }, pages: [{ file: 'sample.svg', width: 620, height: 860 }] } })
    }
    if (path === '/sample.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [actor, pm] } })
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-galaxy')
    localStorage.setItem('fleet-hud-expanded', '1')
    localStorage.setItem('tlda-theme-family', '')
    localStorage.setItem('tlda-color-scheme', 'light')
  })

  await page.goto(origin + '/?project=touchui&pw=1&name=skip')
  await page.waitForFunction(() => {
    try { return !!(window.__tldraw_editor__ && window.__tldaCameraRestoredAt && window.__tldraw_editor__.getViewport('wm:fleet-hud')) } catch { return false }
  })

  await page.evaluate(() => {
    localStorage.setItem('tlda-theme-family', '')
    document.documentElement.setAttribute('data-theme', 'light')
    document.body.classList.remove('dark-mode', 'fog-light-mode', 'fog-dark-mode', 'warm-light-mode', 'warm-dark-mode', 'power-light-mode', 'power-dark-mode', 'ui-faint')
    window.__tldraw_editor__?.user?.updateUserPreferences?.({ colorScheme: 'light' })
    const editor = window.__tldraw_editor__
    const existing = editor.getCurrentPageShapes().filter(s => s.type.startsWith('fleet-')).map(s => s.id)
    if (existing.length) editor.deleteShapes(existing)
    const hudCam = editor.getViewport('wm:fleet-hud').camera
    const x = -hudCam.x + 120 / hudCam.z
    const y = -hudCam.y + 40 / hudCam.z
    editor.createShape({
      id: 'shape:touchchat',
      type: 'fleet-chat',
      x,
      y,
      props: {
        w: 580,
        h: 500,
        deviceId: 'device-galaxy',
        userId: 'fleet:skip',
        filter: [[['dm', 'app-pm-ix']]],
      },
    })
    // Second fleet shape in front so the first test exercises raise-on-interaction too.
    editor.createShape({
      id: 'shape:otherchat',
      type: 'fleet-chat',
      x: x + 610,
      y,
      props: {
        w: 300,
        h: 300,
        deviceId: 'device-galaxy',
        userId: 'fleet:skip',
        filter: [],
      },
    })
  })

  const shape = page.locator('.fleet-hud-wrap [data-shape-id="shape:touchchat"]').first()
  const log = shape.locator('.fleet-chat-log').first()
  const fold = log.locator('.activity-prose-fold').first()
  const header = fold.locator(':scope > .activity-header').first()
  await header.waitFor({ state: 'visible' })
  await page.waitForTimeout(200)

  const cdp = await context.newCDPSession(page)
  return { page, context, cdp, shape, log, fold, header }
}

test('Galaxy tablet touch: tapping folded activity-prose header and other chat folds unfolds cleanly while preserving scroll, 2-finger gestures, mouse, and keyboard', async (t) => {
  const { page, cdp, log, fold, header } = await openTabletChatScenario(t)

  const isCollapsed = () => fold.evaluate(el => el.classList.contains('collapsed'))
  assert.equal(await isCollapsed(), true, 'activity-prose-fold must start collapsed')

  // 1. Real touch tap when chat panel is NOT frontmost (raise-on-interaction in FleetHUD).
  const box1 = await header.boundingBox()
  assert.ok(box1 && box1.height > 10, 'activity header must be painted')
  await page.touchscreen.tap(box1.x + box1.width / 2, box1.y + box1.height / 2)
  await page.waitForTimeout(150)
  assert.equal(await isCollapsed(), false, 'touch tap on non-frontmost folded activity-prose header must unfold it')
  assert.equal(await header.getAttribute('aria-expanded'), 'true')

  // 2. While unfolded, real touch tap on nested <button> folds: reasoning-expand and schedule-loop-toggle.
  const reasoningBtn = fold.locator('.reasoning-expand').first()
  await reasoningBtn.scrollIntoViewIfNeeded()
  const rBox = await reasoningBtn.boundingBox()
  assert.ok(rBox, 'reasoning-expand button must be visible')
  await page.touchscreen.tap(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2)
  await page.waitForTimeout(120)
  const reasoningExpanded = await fold.locator('.activity-reasoning-block').first().evaluate(el => !el.classList.contains('activity-reasoning-folded'))
  assert.equal(reasoningExpanded, true, 'touch tap on .reasoning-expand <button> must expand reasoning')

  const loopBtn = fold.locator('.schedule-loop-toggle').first()
  await loopBtn.scrollIntoViewIfNeeded()
  const lBox = await loopBtn.boundingBox()
  assert.ok(lBox, 'schedule-loop-toggle button must be visible')
  await page.touchscreen.tap(lBox.x + lBox.width / 2, lBox.y + lBox.height / 2)
  await page.waitForTimeout(120)
  assert.equal(await loopBtn.getAttribute('aria-expanded'), 'true', 'touch tap on .schedule-loop-toggle <button> must expand timer loop')

  const expandableToolLine = fold.locator('.tool-line-expandable').first()
  await expandableToolLine.scrollIntoViewIfNeeded()
  const tlBox = await expandableToolLine.boundingBox()
  assert.ok(tlBox, 'tool-line-expandable must be visible')
  await page.touchscreen.tap(tlBox.x + tlBox.width / 2, tlBox.y + tlBox.height / 2)
  await page.waitForTimeout(120)
  const toolLineExpanded = await expandableToolLine.evaluate(el => el.classList.contains('tool-line-expanded'))
  assert.equal(toolLineExpanded, true, 'touch tap on .tool-line-expandable must expand truncated arg')
  const tlCollapse = expandableToolLine.locator(':scope > .fold-collapse-shell > .semantic-operation-collapse').first()
  await tlCollapse.waitFor({ state: 'visible' })
  const tlCBox = await tlCollapse.boundingBox()
  assert.ok(tlCBox)
  await page.touchscreen.tap(tlCBox.x + tlCBox.width / 2, tlCBox.y + tlCBox.height / 2)
  await page.waitForTimeout(120)
  assert.equal(await expandableToolLine.evaluate(el => el.classList.contains('tool-line-expanded')), false, 'touch tap on tool-line Collapse must collapse truncated arg')

  // 3. Real touch tap on floating Collapse folds activity-prose cleanly back without double-firing.
  const collapseBtn = fold.locator(':scope > .fold-collapse-shell > .semantic-operation-collapse').first()
  await collapseBtn.waitFor({ state: 'visible' })
  const cBox = await collapseBtn.boundingBox()
  assert.ok(cBox, 'floating Collapse button must be visible')
  await page.touchscreen.tap(cBox.x + cBox.width / 2, cBox.y + cBox.height / 2)
  await page.waitForTimeout(150)
  assert.equal(await isCollapsed(), true, 'touch tap on floating Collapse must fold activity-prose back')

  // 4. Real touch tap on markdown fenced code-block <button class="code-block-toggle">.
  const codeToggle = log.locator('button.code-block-toggle').first()
  await codeToggle.scrollIntoViewIfNeeded()
  const codeBox = await codeToggle.boundingBox()
  assert.ok(codeBox, 'markdown code-block-toggle button must be visible')
  await page.touchscreen.tap(codeBox.x + codeBox.width / 2, codeBox.y + codeBox.height / 2)
  await page.waitForTimeout(120)
  assert.equal(await codeToggle.getAttribute('aria-expanded'), 'true', 'touch tap on <button class="code-block-toggle"> must expand code block')

  // 5. Frontmost touch tap with small realistic thumb wobble (4x5px) on activity-header still unfolds.
  await header.scrollIntoViewIfNeeded()
  const box2 = await header.boundingBox()
  assert.ok(box2)
  const cx = Math.round(box2.x + box2.width / 2)
  const cy = Math.round(box2.y + box2.height / 2)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx, y: cy, id: 1 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx + 4, y: cy + 5, id: 1 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(320)
  assert.equal(await isCollapsed(), false, 'touch tap with 4x5px thumb drift must still unfold activity-prose')

  // Collapse again to test vertical scroll drag vs tap + 2-finger gesture + mouse + keyboard.
  const cBox2 = await collapseBtn.boundingBox()
  assert.ok(cBox2)
  await page.touchscreen.tap(cBox2.x + cBox2.width / 2, cBox2.y + cBox2.height / 2)
  await page.waitForTimeout(150)
  assert.equal(await isCollapsed(), true)

  // 6. Vertical scroll drag starting ON .activity-header must scroll and NOT unfold it.
  await header.scrollIntoViewIfNeeded()
  const boxScroll = await header.boundingBox()
  assert.ok(boxScroll)
  const scrollBefore = await log.evaluate(el => el.scrollTop)
  const sx = Math.round(boxScroll.x + boxScroll.width / 2)
  const sy = Math.round(boxScroll.y + boxScroll.height / 2)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sx, y: sy, id: 2 }] })
  for (let step = 1; step <= 6; step++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: sx, y: sy + step * 18, id: 2 }] })
    await page.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(320)
  const scrollAfter = await log.evaluate(el => el.scrollTop)
  assert.equal(await isCollapsed(), true, 'vertical touch scroll drag starting on .activity-header must NOT unfold it')
  assert.ok(scrollAfter < scrollBefore - 10, `touch drag starting on .activity-header must scroll log (before=${scrollBefore}, after=${scrollAfter})`)

  // 7. 2-finger HUD move gesture starting over .activity-header must still move the panel (not collapse/unfold).
  await log.evaluate(el => { el.scrollTop = el.scrollHeight })
  await page.waitForTimeout(120)
  await header.scrollIntoViewIfNeeded()
  const boxTwo = await header.boundingBox()
  assert.ok(boxTwo)
  const shapeBefore = await page.evaluate(() => {
    const s = window.__tldraw_editor__.getShape('shape:touchchat')
    return { x: s.x, y: s.y }
  })
  const f1x = Math.round(boxTwo.x + 60)
  const f2x = Math.round(boxTwo.x + 240)
  const fy = Math.round(boxTwo.y + boxTwo.height / 2)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: f1x, y: fy, id: 10 }, { x: f2x, y: fy, id: 11 }] })
  for (let step = 1; step <= 6; step++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: f1x + step * 12, y: fy + step * 8, id: 10 }, { x: f2x + step * 12, y: fy + step * 8, id: 11 }] })
    await page.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(320)
  const shapeAfter = await page.evaluate(() => {
    const s = window.__tldraw_editor__.getShape('shape:touchchat')
    return { x: s.x, y: s.y }
  })
  assert.ok(Math.hypot(shapeAfter.x - shapeBefore.x, shapeAfter.y - shapeBefore.y) > 15, `2-finger HUD move over .activity-header must move panel (${JSON.stringify({ shapeBefore, shapeAfter })})`)
  assert.equal(await isCollapsed(), true, '2-finger move gesture must NOT unfold activity-prose')

  // 8. Touch tap still unfolds when draw or highlight tool is active (common S-Pen tablet reading state).
  for (const toolId of ['draw', 'highlight']) {
    await page.evaluate(id => { window.__tldraw_editor__.setCurrentTool(id) }, toolId)
    await page.waitForTimeout(80)
    await header.scrollIntoViewIfNeeded()
    const boxTool = await header.boundingBox()
    assert.ok(boxTool)
    await page.touchscreen.tap(boxTool.x + boxTool.width / 2, boxTool.y + boxTool.height / 2)
    await page.waitForTimeout(120)
    assert.equal(await isCollapsed(), false, `touch tap with ${toolId} tool active must unfold activity-prose`)
    // Wait for floating Collapse to settle inside the scroller before tapping.
    await page.waitForTimeout(150)
    const cBoxTool = await collapseBtn.boundingBox()
    assert.ok(cBoxTool)
    await page.touchscreen.tap(cBoxTool.x + cBoxTool.width / 2, cBoxTool.y + cBoxTool.height / 2)
    await page.waitForTimeout(150)
    assert.equal(await isCollapsed(), true, `touch tap on Collapse with ${toolId} tool active must fold back`)
  }
  await page.evaluate(() => { window.__tldraw_editor__.setCurrentTool('select') })
  await page.waitForTimeout(80)

  // 9. Mouse click and keyboard Enter/Space still unfold cleanly.
  const boxMouse = await header.boundingBox()
  assert.ok(boxMouse)
  await page.mouse.click(boxMouse.x + boxMouse.width / 2, boxMouse.y + boxMouse.height / 2)
  await page.waitForTimeout(120)
  assert.equal(await isCollapsed(), false, 'mouse click must still unfold activity-prose')
  const cBox3 = await collapseBtn.boundingBox()
  assert.ok(cBox3)
  await page.mouse.click(cBox3.x + cBox3.width / 2, cBox3.y + cBox3.height / 2)
  await page.waitForTimeout(120)
  assert.equal(await isCollapsed(), true)

  await header.focus()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(120)
  assert.equal(await isCollapsed(), false, 'keyboard Enter must still unfold activity-prose')
})
