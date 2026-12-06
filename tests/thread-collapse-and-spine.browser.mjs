// Run after `npx vite build` with: node --import tsx --test tests/thread-collapse-and-spine.browser.mjs
// Real-app Chromium verification of:
// 1. Floating `Collapse` control in an expanded `tlda/thread` card across scroll,
//    canvas zoom != 1 (0.65x and 1.35x), and streaming activity updates (`slot.replaceWith(body)`
//    + `AnchoredChatList` transform shifts).
// 2. Softened `.tool-pretty-thread` left spine in One Light (calm translucent mix
//    instead of loud 100%-opacity `#5b63e6` indigo).
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const actor = { id: 'fleet:reader', name: 'reader', human: true }
const worker = { id: 'fleet:thread-worker', name: 'thread-worker', friendly_name: 'thread-worker', harness: 'claude' }
const peer = { id: 'fleet:peer', name: 'peer', friendly_name: 'peer', harness: 'codex' }

const makeEvent = (id, type, text, metadata, tsMs, from = worker.id) => ({
  id,
  type,
  text,
  metadata,
  from,
  recipients: [actor.id],
  timestamp: new Date(tsMs).toISOString(),
})

function makeThreadSearchResults(baseMs) {
  // 16 substantial messages so expanding the middle creates a tall (>1400px) thread card.
  return Array.from({ length: 16 }, (_, idx) => ({
    id: 500 + idx,
    source: 'fleet',
    type: 'chat',
    from: idx % 2 === 0 ? worker.id : peer.id,
    recipients: [idx % 2 === 0 ? peer.id : worker.id],
    timestamp: new Date(baseMs - (20 - idx) * 30_000).toISOString(),
    text: `Thread message #${idx + 1}: verifying that the floating Collapse control stays visible in the left gutter while reading through a long multi-turn exchange at any canvas zoom or after new activity streams in. Extra detail paragraph line A and line B for realistic vertical height.`,
  }))
}

async function openThreadScenario(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const context = await browser.newContext({ viewport: { width: 1200, height: 860 }, colorScheme: 'light' })
  const page = await context.newPage()
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await context.close(); await browser.close(); room.close() })
  page.setDefaultTimeout(10000)

  const origin = 'http://thread-collapse.test'
  const endpoint = { http: origin, ws: 'ws://thread-collapse.test' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const config = { name: 'threadui', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const entry = { name: 'threadui', pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'sample.tex', targets: [{ texBase: 'sample', pages: 1 }] }

  const now = Date.now()
  const threadResults = makeThreadSearchResults(now)
  const initialEvents = [
    makeEvent(1, 'chat', 'Reading the earlier thread before patching.', {}, now - 120_000),
    makeEvent(2, 'activity', 'thread', {
      tool: 'mcp__tlda__thread',
      arg: 'agent: peer, limit: 20',
      correlationId: 'call-thread-1',
      status: 'completed',
      input: { agent: peer.id, limit: 20 },
    }, now - 90_000),
  ]

  let fleetSocket = null
  const activeSubIds = new Set()

  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-threadui') {
      room.handleSocketConnect({ sessionId: 'threadui', socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage('threadui', String(d)))
      ws.onClose(() => room.handleSocketClose('threadui'))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        if (!msg.id) return
        const responses = {
          login: actor,
          register: { agent: actor },
          'agents-page': { agents: [actor, worker, peer] },
          'fleet-search': { results: threadResults },
        }
        ws.send(JSON.stringify({ id: msg.id, result: responses[msg.type] || {} }))
        if (msg.type === 'subscribe-filter' && JSON.stringify(msg.filter).includes('thread-worker')) {
          fleetSocket = ws
          activeSubIds.add(msg.subId)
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
    const path = url.pathname.replace('/docs/threadui/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/threadui') return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { threadui: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') {
      return route.fulfill({ json: { source: { format: 'latex', root: 'sample.tex' }, document: { format: 'pdf' }, view: { kind: 'svg-pages' }, pages: [{ file: 'sample.svg', width: 620, height: 860 }] } })
    }
    if (path === '/sample.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [actor, worker, peer] } })
    if (path === '/api/search') return route.fulfill({ json: { results: threadResults, total: threadResults.length } })
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-threadui')
    localStorage.setItem('fleet-hud-expanded', '1')
    localStorage.setItem('tlda-theme-family', '')
    localStorage.setItem('tlda-color-scheme', 'light')
  })

  await page.goto(origin + '/?project=threadui&pw=1&name=reader')
  await page.waitForFunction(() => {
    try { return !!(window.__tldraw_editor__ && window.__tldaCameraRestoredAt && window.__tldraw_editor__.getViewport('wm:fleet-hud')) } catch { return false }
  })

  // Ensure true One Light theme is active (default light theme family + tldraw light colorScheme).
  await page.evaluate(() => {
    localStorage.setItem('tlda-theme-family', '')
    document.documentElement.setAttribute('data-theme', 'light')
    document.body.classList.remove('dark-mode', 'fog-light-mode', 'fog-dark-mode', 'warm-light-mode', 'warm-dark-mode', 'power-light-mode', 'power-dark-mode', 'ui-faint')
    window.__tldraw_editor__?.user?.updateUserPreferences?.({ colorScheme: 'light' })
  })

  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const existing = editor.getCurrentPageShapes().filter(s => s.type.startsWith('fleet-')).map(s => s.id)
    if (existing.length) editor.deleteShapes(existing)
    const hudCam = editor.getViewport('wm:fleet-hud')?.camera || { x: 0, y: 0, z: 1 }
    const x = -hudCam.x + 40 / hudCam.z
    const y = -hudCam.y + 40 / hudCam.z
    editor.createShape({
      id: 'shape:threadui',
      type: 'fleet-chat',
      x,
      y,
      props: {
        w: 620,
        h: 520,
        deviceId: 'device-threadui',
        userId: 'fleet:reader',
        filter: [[['dm', 'thread-worker']]],
      },
    })
    editor.bringToFront(['shape:threadui'])
  })

  const shape = page.locator('.fleet-hud-wrap [data-shape-id="shape:threadui"]').first()
  const log = shape.locator('.fleet-chat-log').first()
  await log.locator('.tool-pretty-thread .pretty-expand-btn').first().waitFor({ state: 'visible' })
  await page.waitForTimeout(150)

  const emitEvent = (ev) => {
    assert.ok(fleetSocket && activeSubIds.size > 0)
    for (const subId of activeSubIds) {
      fleetSocket.send(JSON.stringify({ event: 'filter-event', data: { subId, event: ev } }))
    }
  }

  return { page, shape, log, emitEvent, now }
}

test('One Light: thread Collapse stays visible across zoom != 1, scroll, and streaming row updates, and thread spine is softened', async (t) => {
  const { page, shape, log, emitEvent, now } = await openThreadScenario(t)

  // 1. Collapsed thread keeps Collapse hidden (c0d2c3f15) and softens the One Light thread spine.
  const initialAudit = await log.evaluate((scroller) => {
    const shell = scroller.querySelector('.thread-shell')
    const btn = shell?.querySelector(':scope > .semantic-operation-collapse')
    const thread = scroller.querySelector('.tool-pretty-thread')
    return {
      isMiddleOpen: shell?.classList.contains('thread-middle-open') || false,
      btnDisplay: btn ? getComputedStyle(btn).display : null,
      spineBorderLeft: thread ? getComputedStyle(thread).borderLeftColor : null,
    }
  })
  assert.equal(initialAudit.isMiddleOpen, false)
  assert.equal(initialAudit.btnDisplay, 'none', 'collapsed thread must keep Collapse hidden')
  assert.ok(initialAudit.spineBorderLeft, 'thread spine borderLeftColor must compute')
  // Must NOT be full-opacity vivid indigo rgb(91, 99, 230); must be translucent ~0.28 alpha.
  assert.notEqual(initialAudit.spineBorderLeft, 'rgb(91, 99, 230)', 'One Light spine must not be full-opacity #5b63e6')
  assert.match(
    initialAudit.spineBorderLeft,
    /rgba\(91,\s*99,\s*230,\s*0\.2[5-9]\d*\)|color\(srgb\s+[\d.]+\s+[\d.]+\s+[\d.]+\s*\/\s*0\.28\)/,
    `expected calm ~28% accent spine, got: ${initialAudit.spineBorderLeft}`,
  )

  // 2. Expand the thread middle (`… 11 messages …`) and confirm Collapse appears in the gutter.
  await log.locator('.tool-pretty-thread .pretty-expand-btn').first().evaluate(el => el.click())
  await page.waitForTimeout(150)

  const measureCollapseInViewport = async (label) => {
    await page.waitForTimeout(120)
    const info = await log.evaluate((scroller) => {
      const shell = scroller.querySelector('.thread-shell')
      const btn = shell?.querySelector(':scope > .semantic-operation-collapse')
      if (!shell || !btn) return null
      const sRect = scroller.getBoundingClientRect()
      const shRect = shell.getBoundingClientRect()
      const bRect = btn.getBoundingClientRect()
      const slice = scroller.querySelector('.fleet-chat-anchored-slice')
      return {
        open: shell.classList.contains('thread-middle-open'),
        display: getComputedStyle(btn).display,
        topStyle: btn.style.top,
        scrollerTop: sRect.top,
        scrollerBottom: sRect.bottom,
        scrollerHeight: sRect.height,
        shellTop: shRect.top,
        shellHeight: shRect.height,
        btnTop: bRect.top,
        btnBottom: bRect.bottom,
        btnHeight: bRect.height,
        scrollTop: scroller.scrollTop,
        sliceTransform: slice?.style.transform || '',
        insideScroller: bRect.top >= sRect.top - 4 && bRect.bottom <= sRect.bottom + 4,
      }
    })
    assert.ok(info, `${label}: shell/btn must exist`)
    assert.equal(info.open, true, `${label}: thread-middle-open must stay set`)
    assert.equal(info.display, 'block', `${label}: Collapse must be displayed`)
    assert.ok(info.btnHeight > 10, `${label}: Collapse must have painted height: ${JSON.stringify(info)}`)
    assert.equal(info.insideScroller, true, `${label}: Collapse must stay visible inside scroller viewport: ${JSON.stringify(info)}`)
    return info
  }

  await measureCollapseInViewport('zoom=1.0 initial open')

  // 3. Test real CSS zoom = 0.65 (zoomed out — the exact scenario where old hi=shellRect.height
  //    stranded Collapse off the top when scrolled into the bottom half of the thread!).
  const setShapeZoom = async (z) => {
    await log.evaluate((scroller, zoom) => {
      const card = scroller.closest('.fleet-chat-shape')
      if (card) {
        card.style.transformOrigin = 'top left'
        card.style.transform = zoom === 1 ? '' : `scale(${zoom})`
      }
    }, z)
    await page.waitForTimeout(80)
  }

  const scrollByWheel = async (deltaY) => {
    await log.evaluate((scroller, dy) => {
      scroller.__tldaNoteWheelIntent?.(dy, 0, 0)
      scroller.scrollTop = Math.max(0, scroller.scrollTop + dy)
    }, deltaY)
    await page.waitForTimeout(120)
  }

  await setShapeZoom(0.65)
  // Scroll near the bottom of the tall thread while zoomed out.
  await scrollByWheel(1200)
  const z065Bottom = await measureCollapseInViewport('zoom=0.65 bottom half of expanded thread')
  assert.ok(Math.abs(z065Bottom.scrollerHeight / 475 - 0.65) < 0.08, `expected scaled scroller at 0.65x: ${JSON.stringify(z065Bottom)}`)

  // Scroll to upper half of the thread while zoomed out.
  await scrollByWheel(-650)
  await measureCollapseInViewport('zoom=0.65 upper half of expanded thread')

  // 4. Test real CSS zoom = 1.35 (zoomed in).
  await setShapeZoom(1.35)
  await scrollByWheel(300)
  await measureCollapseInViewport('zoom=1.35 mid-thread')

  // Return to zoom = 1.0 and stream a new activity event into the SAME activity group
  // (forces ChatMessageRow dangerouslySetInnerHTML + slot.replaceWith(body) + AnchoredChatList transform shift).
  await setShapeZoom(1)
  emitEvent(makeEvent(3, 'activity', 'Bash', {
    tool: 'Bash',
    arg: 'echo streaming after open thread',
    correlationId: 'call-bash-stream',
    status: 'completed',
    input: { command: 'echo streaming after open thread' },
    result: { line: 'streaming after open thread' },
  }, now - 30_000))
  await log.locator('.tool-line[data-tool-name="Bash"]').waitFor({ state: 'visible' })
  await measureCollapseInViewport('zoom=1.0 after streaming activity into same row')

  // Optional visual capture when TLDA_THREAD_SHOT_PATH is set.
  if (process.env.TLDA_THREAD_SHOT_PATH) {
    await shape.screenshot({ path: process.env.TLDA_THREAD_SHOT_PATH })
  }

  // 5. Clicking Collapse folds the thread cleanly back to its range view.
  await log.locator('.thread-shell > .semantic-operation-collapse').first().evaluate(btn => {
    btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  })
  await page.waitForTimeout(150)
  const afterCollapse = await log.evaluate((scroller) => {
    const shell = scroller.querySelector('.thread-shell')
    const btn = shell?.querySelector(':scope > .semantic-operation-collapse')
    return {
      isMiddleOpen: shell?.classList.contains('thread-middle-open') || false,
      btnDisplay: btn ? getComputedStyle(btn).display : null,
    }
  })
  assert.equal(afterCollapse.isMiddleOpen, false, 'Collapse click must close thread middle')
  assert.equal(afterCollapse.btnDisplay, 'none', 'Collapse must hide again once collapsed')
})

test('Tail pinning: ThinkingStatus stays 100% unclipped above composer across arrivals, in-place growth, 1s ticks, and bottom scroll', async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const context = await browser.newContext({ viewport: { width: 1200, height: 860 }, colorScheme: 'light' })
  const page = await context.newPage()
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await context.close(); await browser.close(); room.close() })
  page.setDefaultTimeout(10000)

  const origin = 'http://tail-pin.test'
  const endpoint = { http: origin, ws: 'ws://tail-pin.test' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const config = { name: 'tailpin', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const entry = { name: 'tailpin', pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'sample.tex', targets: [{ texBase: 'sample', pages: 1 }] }

  const now = Date.now()
  const initialEvents = [
    ...Array.from({ length: 14 }, (_, idx) =>
      makeEvent(10 + idx, 'chat', `Earlier turn #${idx + 1}: filling the chat log well past one viewport so tail pinning is active.`, {}, now - (20 - idx) * 20_000),
    ),
    makeEvent(50, 'activity', 'Bash', {
      tool: 'Bash',
      arg: 'python3 -c "print(1)"',
      correlationId: 'call-tail-bash',
      status: 'completed',
      input: { command: 'python3 -c "print(1)"' },
      result: { line: '1' },
    }, now - 15_000),
    makeEvent(51, 'activity', 'ScheduleWakeup', {
      tool: 'ScheduleWakeup',
      arg: 'delaySeconds: 120, reason: Check build completion and review notes',
      correlationId: 'call-tail-timer',
      status: 'started',
      input: { delaySeconds: 120, fireAt: now + 104_000, reason: 'Check build completion and review notes', timerCondition: 'any' },
    }, now - 10_000),
  ]

  let fleetSocket = null
  const activeSubIds = new Set()

  const thinkingWorker = {
    ...worker,
    runtime_status: {
      kind: 'ai',
      status: 'awake',
      activity: 'thinking',
      evidence: { activity_at: new Date(now - 800_000).toISOString() },
    },
  }
  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-tailpin') {
      room.handleSocketConnect({ sessionId: 'tailpin', socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage('tailpin', String(d)))
      ws.onClose(() => room.handleSocketClose('tailpin'))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        if (!msg.id) return
        const responses = {
          login: actor,
          register: { agent: actor },
          'agents-page': { agents: [actor, thinkingWorker] },
        }
        ws.send(JSON.stringify({ id: msg.id, result: responses[msg.type] || {} }))
        if (msg.type === 'subscribe-filter' && JSON.stringify(msg.filter).includes('thread-worker')) {
          fleetSocket = ws
          activeSubIds.add(msg.subId)
          ws.send(JSON.stringify({ event: 'filter-events', data: { subId: msg.subId, events: initialEvents, hasMore: false } }))
          ws.send(JSON.stringify({ event: 'agent-status', data: { agent: worker.id, activity: 'thinking', ts: new Date(now - 800_000).toISOString() } }))
        }
      })
    } else {
      ws.close()
    }
  })

  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname.replace('/docs/tailpin/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/tailpin') return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { tailpin: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') {
      return route.fulfill({ json: { source: { format: 'latex', root: 'sample.tex' }, document: { format: 'pdf' }, view: { kind: 'svg-pages' }, pages: [{ file: 'sample.svg', width: 620, height: 860 }] } })
    }
    if (path === '/sample.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [actor, thinkingWorker] } })
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-tailpin')
    localStorage.setItem('fleet-hud-expanded', '1')
    localStorage.setItem('tlda-theme-family', '')
    localStorage.setItem('tlda-color-scheme', 'light')
  })

  await page.goto(origin + '/?project=tailpin&pw=1&name=reader')
  await page.waitForFunction(() => {
    try { return !!(window.__tldraw_editor__ && window.__tldaCameraRestoredAt && window.__tldraw_editor__.getViewport('wm:fleet-hud')) } catch { return false }
  })

  // Match Skip's larger One Light font size so ThinkingStatus is realistically tall.
  await page.evaluate(() => {
    localStorage.setItem('tlda-theme-family', '')
    document.documentElement.setAttribute('data-theme', 'light')
    document.body.classList.remove('dark-mode', 'fog-light-mode', 'fog-dark-mode', 'warm-light-mode', 'warm-dark-mode', 'power-light-mode', 'power-dark-mode', 'ui-faint')
    window.__tldraw_editor__?.user?.updateUserPreferences?.({ colorScheme: 'light' })
    document.documentElement.style.setProperty('--fleet-base-font', '16px')
    const editor = window.__tldraw_editor__
    const existing = editor.getCurrentPageShapes().filter(s => s.type.startsWith('fleet-')).map(s => s.id)
    if (existing.length) editor.deleteShapes(existing)
    const hudCam = editor.getViewport('wm:fleet-hud')?.camera || { x: 0, y: 0, z: 1 }
    const x = -hudCam.x + 40 / hudCam.z
    const y = -hudCam.y + 40 / hudCam.z
    editor.createShape({
      id: 'shape:tailpin',
      type: 'fleet-chat',
      x,
      y,
      props: {
        w: 580,
        h: 460,
        deviceId: 'device-tailpin',
        userId: 'fleet:reader',
        filter: [[['dm', 'thread-worker']]],
      },
    })
    editor.bringToFront(['shape:tailpin'])
  })

  const shape = page.locator('.fleet-hud-wrap [data-shape-id="shape:tailpin"]').first()
  const log = shape.locator('.fleet-chat-log').first()
  await log.locator('.chat-thinking').first().waitFor({ state: 'visible' })
  await page.waitForTimeout(200)

  const measureStatusFooter = async (label) => {
    await page.waitForTimeout(120)
    const m = await shape.evaluate((rootEl) => {
      const scroller = rootEl.querySelector('.fleet-chat-log')
      const composer = rootEl.querySelector('.fleet-chat-input-area')
      const statusRow = scroller?.querySelector('[data-chat-item-key="__status__"]')
      const thinking = statusRow?.querySelector('.chat-thinking')
      if (!scroller || !composer || !statusRow || !thinking) return null
      const sRect = scroller.getBoundingClientRect()
      const cRect = composer.getBoundingClientRect()
      const rRect = statusRow.getBoundingClientRect()
      const tRect = thinking.getBoundingClientRect()
      return {
        scrollerBottom: sRect.bottom,
        composerTop: cRect.top,
        rowTop: rRect.top,
        rowBottom: rRect.bottom,
        thinkingBottom: tRect.bottom,
        clippedByScroller: Math.max(0, rRect.bottom - sRect.bottom),
        clippedByComposer: Math.max(0, rRect.bottom - cRect.top),
        scrollTop: scroller.scrollTop,
      }
    })
    assert.ok(m, `${label}: footer elements must exist`)
    assert.ok(m.clippedByScroller <= 1, `${label}: __status__ must not be clipped by scroller bottom (${JSON.stringify(m)})`)
    assert.ok(m.clippedByComposer <= 1, `${label}: __status__ must not be obscured by composer (${JSON.stringify(m)})`)
    return m
  }

  await measureStatusFooter('initial mount with active ThinkingStatus + ScheduleWakeup')

  // Stream in-place activity growth into the same activity card right above ThinkingStatus.
  for (const subId of activeSubIds) {
    fleetSocket.send(JSON.stringify({
      event: 'filter-event',
      data: {
        subId,
        event: makeEvent(52, 'activity', 'Bash', {
          tool: 'Bash',
          arg: 'echo checking long line that wraps and grows the activity card above ThinkingStatus',
          correlationId: 'call-tail-grow',
          status: 'completed',
          input: { command: 'echo checking long line that wraps and grows the activity card above ThinkingStatus' },
          result: { line: 'line 1\nline 2\nline 3' },
        }, now - 5_000),
      },
    }))
  }
  await log.locator('.tool-line[data-tool-name="Bash"]').nth(1).waitFor({ state: 'visible' })
  await measureStatusFooter('after in-place activity card growth')

  // Stream a new chat message arrival right before ThinkingStatus.
  for (const subId of activeSubIds) {
    fleetSocket.send(JSON.stringify({
      event: 'filter-event',
      data: {
        subId,
        event: makeEvent(53, 'chat', 'Fresh arrival message right before the thinking status footer.', {}, now),
      },
    }))
  }
  await log.getByText('Fresh arrival message right before').waitFor({ state: 'visible' })
  const afterArrival = await measureStatusFooter('after chat message arrival')

  // Wait >1.2s so 1-second ElapsedTime / ScheduleWakeup tickers run, then verify zero snap-back or clipping.
  await page.waitForTimeout(1250)
  const afterTick = await measureStatusFooter('after 1.25s elapsed/timer tick')
  assert.ok(Math.abs(afterTick.rowBottom - afterArrival.rowBottom) <= 2, `footer must not jump/snap on 1s tick (${JSON.stringify({ afterArrival, afterTick })})`)

  // Scroll up slightly and push down to the bottom edge, then wait 1.25s to confirm zero snap-back.
  await log.evaluate(el => { el.scrollTop = el.scrollTop - 40 })
  await page.waitForTimeout(100)
  await log.evaluate(el => { el.scrollTop = el.scrollHeight })
  await measureStatusFooter('immediately after scrolling to bottom edge')
  await page.waitForTimeout(1250)
  await measureStatusFooter('1.25s after scrolling to bottom edge (zero snap-back)')
})
