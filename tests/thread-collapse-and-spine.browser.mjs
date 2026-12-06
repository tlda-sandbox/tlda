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
const worker = { id: 'fleet:thread-worker', name: 'thread-worker', harness: 'claude' }
const peer = { id: 'fleet:peer', name: 'peer', harness: 'codex' }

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
  const context = await browser.newContext({ viewport: { width: 1200, height: 860 } })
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
    makeEvent(2, 'activity', 'tlda/thread', {
      tool: 'tlda/thread',
      arg: 'agent: peer, limit: 20',
      correlationId: 'call-thread-1',
      status: 'completed',
      input: { agent: 'peer', limit: 20 },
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
          search: { results: threadResults, total: threadResults.length },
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
  })

  await page.goto(origin + '/?project=threadui&pw=1&name=reader')
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)

  // Ensure One Light theme is active (default body with no theme override class).
  await page.evaluate(() => {
    document.documentElement.removeAttribute('data-theme')
    document.body.classList.remove('dark-mode', 'fog-light-mode', 'fog-dark-mode', 'warm-light-mode', 'warm-dark-mode', 'power-light-mode', 'power-dark-mode', 'ui-faint')
  })

  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    editor.setCamera({ x: 0, y: 0, z: 1 })
    const { x, y } = editor.screenToPage({ x: 40, y: 70 })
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
        filter: [[['from', 'thread-worker']]],
      },
    })
    editor.bringToFront(['shape:threadui'])
  })

  const log = page.locator('[data-shape-id="shape:threadui"]:visible .fleet-chat-log').first()
  await log.locator('.tool-pretty-thread .pretty-expand-btn').first().waitFor({ state: 'visible' })
  await page.waitForTimeout(150)

  const emitEvent = (ev) => {
    assert.ok(fleetSocket && activeSubIds.size > 0)
    for (const subId of activeSubIds) {
      fleetSocket.send(JSON.stringify({ event: 'filter-event', data: { subId, event: ev } }))
    }
  }

  return { page, log, emitEvent, now }
}

test('One Light: thread Collapse stays visible across zoom != 1, scroll, and streaming row updates, and thread spine is softened', async (t) => {
  const { page, log, emitEvent, now } = await openThreadScenario(t)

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
      return {
        open: shell.classList.contains('thread-middle-open'),
        display: getComputedStyle(btn).display,
        topStyle: btn.style.top,
        scrollerTop: sRect.top,
        scrollerBottom: sRect.bottom,
        shellHeight: shRect.height,
        btnTop: bRect.top,
        btnBottom: bRect.bottom,
        btnHeight: bRect.height,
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

  // 3. Test canvas zoom = 0.65 (zoomed out — the exact scenario where old hi=shellRect.height
  //    stranded Collapse off the top when scrolled into the bottom half of the thread!).
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const cam = editor.getCamera()
    editor.setCamera({ ...cam, z: 0.65 })
  })
  await page.waitForTimeout(100)
  // Scroll near the bottom of the tall thread while zoomed out.
  await log.evaluate(scroller => {
    scroller.scrollTop = scroller.scrollHeight
  })
  await measureCollapseInViewport('zoom=0.65 bottom half of expanded thread')

  // Scroll to top of the thread while zoomed out.
  await log.evaluate(scroller => {
    scroller.scrollTop = Math.max(0, scroller.scrollTop - 800)
  })
  await measureCollapseInViewport('zoom=0.65 upper half of expanded thread')

  // 4. Test canvas zoom = 1.35 (zoomed in).
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const cam = editor.getCamera()
    editor.setCamera({ ...cam, z: 1.35 })
  })
  await page.waitForTimeout(100)
  await log.evaluate(scroller => {
    scroller.scrollTop = scroller.scrollTop + 400
  })
  await measureCollapseInViewport('zoom=1.35 mid-thread')

  // Return to zoom = 1.0 and stream a new activity event into the SAME activity group
  // (forces ChatMessageRow dangerouslySetInnerHTML + slot.replaceWith(body) + AnchoredChatList transform shift).
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const cam = editor.getCamera()
    editor.setCamera({ ...cam, z: 1 })
  })
  await page.waitForTimeout(100)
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
    const shapeEl = page.locator('[data-shape-id="shape:threadui"]:visible').first()
    await shapeEl.screenshot({ path: process.env.TLDA_THREAD_SHOT_PATH })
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
