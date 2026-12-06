// Run after `npx vite build` with: node --import tsx --test tests/chat-scroll-physics.browser.mjs
// Real-app Chromium verification of AnchoredChatList scroll physics across:
//   1. Desktop (z=1): scrolled up inside a tall straddling live activity card
//      receiving bottom appends, above-marker growth inside the same card,
//      zero-net-height (+80 / -80 CSS px) internal refresh, and merged repeat
//      tlda/thread calls (retaining DOM host with zero "loading..." collapse).
//   2. Zoomed canvas (z=0.75): coordinate unity across commit + ResizeObserver.
//   3. Mobile viewport (390x844, touch): scrolled up inside a growing live
//      activity card with zero painted-content jump.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const actor = { id: 'fleet:reader', name: 'reader', human: true }
const worker = { id: 'fleet:scroll-worker', name: 'scroll-worker', harness: 'claude' }

const makeEvent = (id, type, text, metadata, secOffset = id) => ({
  id,
  type,
  text,
  metadata,
  from: worker.id,
  recipients: [actor.id],
  timestamp: new Date(Date.UTC(2026, 5, 1, 12, 0, secOffset)).toISOString(),
})

const makeThreadHits = (count) => Array.from({ length: count }, (_, i) => ({
  id: 500 + i,
  source: 'fleet',
  type: 'chat',
  from: i % 2 === 0 ? actor.id : worker.id,
  recipients: [i % 2 === 0 ? worker.id : actor.id],
  text: `Thread entry ${i + 1}: reviewing anchored scroll stillness invariants.`,
  timestamp: new Date(Date.UTC(2026, 5, 1, 11, 0, i)).toISOString(),
}))

function settle(locator) {
  return locator.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
}

async function openScrollScenario(t, { viewport = { width: 1024, height: 830 }, hasTouch = false, isMobile = false, zoom = 1 } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const context = await browser.newContext({ viewport, hasTouch, isMobile })
  const page = await context.newPage()
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await context.close(); await browser.close(); room.close() })
  page.setDefaultTimeout(10000)

  const origin = 'http://scroll-physics.test'
  const endpoint = { http: origin, ws: 'ws://scroll-physics.test' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const config = { name: 'scroll', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const entry = { name: 'scroll', pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'sample.tex', targets: [{ texBase: 'sample', pages: 1 }] }

  let threadHits = makeThreadHits(8)
  let fleetSocket = null
  const activeSubIds = new Set()

  // Build an activity stream with:
  //   - leading chat messages above
  //   - a tall live activity card containing:
  //       * a merged tlda/thread card near the top
  //       * editable above-marker tool call (id 20, call-above)
  //       * spacer tool calls (id 21..25)
  //       * the reader's marker tool call (id 26, call-marker)
  //       * editable below-marker tool call (id 27, call-below)
  //       * trailing tool calls (id 28..32)
  //   - trailing chat message below
  const blockText = (label, lines) => Array.from({ length: lines }, (_, i) => `${label} line ${i + 1}`).join('\n')
  const initialEvents = [
    makeEvent(1, 'chat', 'Earlier discussion before the live activity run.'),
    makeEvent(2, 'chat', 'Second context message above the live activity run.'),
    makeEvent(20, 'activity', '_text', {
      tool: '_text',
      arg: blockText('above-initial', 3),
    }),
    ...Array.from({ length: 5 }, (_, i) => makeEvent(21 + i, 'activity', 'Bash', {
      tool: 'Bash',
      arg: `echo pre-${i}`,
      correlationId: `call-pre-${i}`,
      input: { command: `echo pre-${i}` },
      result: blockText(`pre-${i}`, 4),
    })),
    makeEvent(26, 'activity', 'Bash', {
      tool: 'Bash',
      arg: 'echo READING-MARKER',
      correlationId: 'call-marker',
      input: { command: 'echo READING-MARKER' },
      result: blockText('READING-MARKER', 4),
    }),
    makeEvent(27, 'activity', '_text', {
      tool: '_text',
      arg: blockText('below-initial', 9),
    }),
    ...Array.from({ length: 8 }, (_, i) => makeEvent(28 + i, 'activity', 'Bash', {
      tool: 'Bash',
      arg: `echo post-${i}`,
      correlationId: `call-post-${i}`,
      input: { command: `echo post-${i}` },
      result: blockText(`post-${i}`, 4),
    })),
    makeEvent(36, 'activity', 'thread', {
      tool: 'mcp__tlda__thread',
      correlationId: 'call-thread-1',
      input: { agent: worker.id, limit: 10 },
    }),
  ]

  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-scroll') {
      room.handleSocketConnect({ sessionId: 'scroll', socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage('scroll', String(d)))
      ws.onClose(() => room.handleSocketClose('scroll'))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        if (!msg.id) return
        const responses = {
          login: actor,
          register: { agent: actor },
          'agents-page': { agents: [actor, worker] },
          'fleet-search': { results: threadHits },
        }
        ws.send(JSON.stringify({ id: msg.id, result: responses[msg.type] || {} }))
        if (msg.type === 'subscribe-filter' && JSON.stringify(msg.filter).includes('scroll-worker')) {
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
    const path = url.pathname.replace('/docs/scroll/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/scroll') return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { scroll: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') {
      return route.fulfill({ json: { source: { format: 'latex', root: 'sample.tex' }, document: { format: 'pdf' }, view: { kind: 'svg-pages' }, pages: [{ file: 'sample.svg', width: 620, height: 860 }] } })
    }
    if (path === '/sample.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [actor, worker] } })
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-scroll')
    localStorage.setItem('fleet-hud-expanded', '1')
  })

  await page.goto(origin + '/?project=scroll&pw=1&name=reader')
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)

  const panelW = isMobile ? 350 : 500
  const panelH = isMobile ? 560 : 420
  await page.evaluate(({ panelW, panelH, zoom }) => {
    const editor = window.__tldraw_editor__
    editor.setCamera({ ...editor.getCamera(), z: zoom })
    const { x, y } = editor.screenToPage({ x: isNaN(panelW) ? 20 : 20, y: 80 })
    editor.createShape({
      id: 'shape:scroll',
      type: 'fleet-chat',
      x,
      y,
      props: {
        w: panelW,
        h: panelH,
        deviceId: 'device-scroll',
        userId: 'fleet:reader',
        filter: [[['from', 'scroll-worker']]],
      },
    })
    editor.bringToFront(['shape:scroll'])
  }, { panelW, panelH, zoom })

  const log = page.locator('[data-shape-id="shape:scroll"]:visible .fleet-chat-log').first()
  await log.waitFor({ state: 'visible' })
  // Center the chat shape on screen so wheel/pointer events hit it cleanly.
  await log.evaluate((el, z) => {
    const { left, top } = el.getBoundingClientRect()
    const editor = window.__tldraw_editor__
    const c = editor.getCamera()
    editor.setCamera({ ...c, z, x: c.x + (20 - left) / z, y: c.y + (80 - top) / z })
  }, zoom)

  // Wait for the live activity card and its embedded thread card to finish rendering.
  const marker = log.locator('[data-tool-id="call-marker"]')
  await marker.waitFor({ state: 'attached' })
  // Expand the activity card if folded so all tool calls are visible in flow.
  const activityHeader = log.locator('.chat-activity-card.collapsed > .activity-header').first()
  if (await activityHeader.count()) {
    await activityHeader.evaluate(el => el.click())
  }
  await marker.waitFor({ state: 'visible' })
  await log.locator('.tool-pretty-thread .chat-line').first().waitFor({ state: 'visible' })
  // Allow mount goToTail rAF loop and initial ResizeObserver settle to finish.
  await page.waitForTimeout(350)
  await settle(log)

  // If testing zoomed coordinates (zoom !== 1) and the HUD counter-scaled the
  // shape back to ~1.0, apply an explicit CSS transform scale(zoom) on the
  // shape host so getBoundingClientRect() genuinely runs at `zoom * cssPx`.
  if (zoom !== 1) {
    await log.evaluate((scroller, z) => {
      const curScale = scroller.offsetHeight > 0 ? scroller.getBoundingClientRect().height / scroller.offsetHeight : 1
      if (Math.abs(curScale - z) > 0.05) {
        const shapeHost = scroller.closest('[data-shape-id="shape:scroll"]') || scroller.parentElement
        if (shapeHost) {
          shapeHost.style.transformOrigin = 'top left'
          shapeHost.style.transform = `scale(${z})`
        }
      }
    }, zoom)
    await settle(log)
    const appliedScale = await log.evaluate(s => (s.offsetHeight > 0 ? s.getBoundingClientRect().height / s.offsetHeight : 1))
    assert.ok(Math.abs(appliedScale - zoom) < 0.03, `positive control: expected zoomed scale ~${zoom}, got ${appliedScale}`)
  }

  const emitEvent = (ev) => {
    assert.ok(fleetSocket && activeSubIds.size > 0, 'fleet socket must be subscribed')
    for (const subId of activeSubIds) {
      fleetSocket.send(JSON.stringify({ event: 'filter-event', data: { subId, event: ev } }))
    }
  }
  const emitUpdate = (data) => {
    assert.ok(fleetSocket, 'fleet socket must be subscribed')
    fleetSocket.send(JSON.stringify({ event: 'event-update', data }))
  }
  const setThreadHits = (next) => { threadHits = next }

  const markerCssY = () => log.evaluate((scroller) => {
    const m = scroller.querySelector('[data-tool-id="call-marker"]')
    if (!m) return null
    const scale = scroller.offsetHeight > 0 ? scroller.getBoundingClientRect().height / scroller.offsetHeight : 1
    return (m.getBoundingClientRect().top - scroller.getBoundingClientRect().top) / scale
  })

  // Scroll up so call-marker sits squarely inside the viewport (~60 CSS px from top)
  // while the live activity card straddles the top edge of the viewport!
  await log.evaluate((scroller) => {
    const m = scroller.querySelector('[data-tool-id="call-marker"]')
    const scale = scroller.offsetHeight > 0 ? scroller.getBoundingClientRect().height / scroller.offsetHeight : 1
    const currentY = (m.getBoundingClientRect().top - scroller.getBoundingClientRect().top) / scale
    scroller.__tldaNoteWheelIntent?.(-100, 0, 0)
    scroller.scrollTop += (currentY - 60)
  })
  // Wait for follow-off settle timer (250ms) + layout/effect settle.
  await page.waitForTimeout(350)
  await settle(log)

  const tailPinnedAfterScroll = await log.evaluate(s => s.hasAttribute('data-chat-tail-pinned'))
  assert.equal(tailPinnedAfterScroll, false, 'positive control: reader must be off-tail before testing stillness')

  const baselineY = await markerCssY()
  assert.ok(baselineY !== null && baselineY >= 20 && baselineY <= 120, `expected marker near 60 CSS px, got ${baselineY}`)

  return { page, log, emitEvent, emitUpdate, setThreadHits, markerCssY, baselineY, blockText }
}

async function verifyStillnessSuite(t, opts, label) {
  const { page, log, emitEvent, emitUpdate, setThreadHits, markerCssY, baselineY, blockText } = await openScrollScenario(t, opts)

  // Tag the existing .semantic-operation-body DOM node to verify retention across merged repeat thread calls.
  await log.evaluate((scroller) => {
    const body = scroller.querySelector('.semantic-operation-body')
    if (body) body.__scrollPhysicsIdentityToken = 'retained-thread-host'
  })

  // 1. Stream 4 live bottom appends to the SAME straddling live activity card.
  const heightBeforeStream = await log.locator('[data-chat-item-key^="activity:"]').first().evaluate(el => el.offsetHeight)
  for (let i = 0; i < 4; i++) {
    emitEvent(makeEvent(40 + i, 'activity', 'Bash', {
      tool: 'Bash',
      arg: `echo streamed-${i}`,
      correlationId: `call-stream-${i}`,
      input: { command: `echo streamed-${i}` },
      result: blockText(`streamed-${i}`, 6),
    }))
    await log.locator(`[data-tool-id="call-stream-${i}"]`).waitFor({ state: 'attached' })
    await settle(log)
    const y = await markerCssY()
    assert.ok(
      Math.abs(y - baselineY) <= 1.0,
      `${label}: bottom append #${i + 1} drifted marker from ${baselineY.toFixed(2)} to ${y?.toFixed(2)} CSS px`,
    )
  }
  const heightAfterStream = await log.locator('[data-chat-item-key^="activity:"]').first().evaluate(el => el.offsetHeight)
  assert.ok(heightAfterStream - heightBeforeStream >= 150, `${label}: positive control — expected live activity row to grow >=150px on bottom appends, grew ${heightAfterStream - heightBeforeStream}px`)

  // 2. Grow a prose block ABOVE call-marker inside the SAME straddling live activity card.
  const heightBeforeAboveGrow = await log.locator('[data-chat-item-key^="activity:"]').first().evaluate(el => el.offsetHeight)
  emitUpdate({
    id: 20,
    metadata_patch: {
      tool: '_text',
      arg: blockText('above-grown', 9),
    },
  })
  await page.waitForFunction(() => document.body.textContent?.includes('above-grown line 9'))
  await settle(log)
  const heightAfterAboveGrow = await log.locator('[data-chat-item-key^="activity:"]').first().evaluate(el => el.offsetHeight)
  assert.ok(heightAfterAboveGrow - heightBeforeAboveGrow >= 40, `${label}: positive control — expected above-marker growth >=40px, grew ${heightAfterAboveGrow - heightBeforeAboveGrow}px`)
  const yAfterAboveGrow = await markerCssY()
  assert.ok(
    Math.abs(yAfterAboveGrow - baselineY) <= 1.0,
    `${label}: growth above marker inside straddling card drifted marker from ${baselineY.toFixed(2)} to ${yAfterAboveGrow?.toFixed(2)} CSS px`,
  )

  // 3. Dot's zero-net-height internal shift: grow block 20 above marker by +6 lines
  //    AND shrink block 27 below marker by -6 lines in the same refresh cycle.
  const markerTopInRowBeforeZeroNet = await log.evaluate((scroller) => {
    const row = scroller.querySelector('[data-chat-item-key^="activity:"]')
    const m = scroller.querySelector('[data-tool-id="call-marker"]')
    const scale = scroller.offsetHeight > 0 ? scroller.getBoundingClientRect().height / scroller.offsetHeight : 1
    return (m.getBoundingClientRect().top - row.getBoundingClientRect().top) / scale
  })
  emitUpdate({
    id: 20,
    metadata_patch: { tool: '_text', arg: blockText('above-zero-net', 15) },
  })
  emitUpdate({
    id: 27,
    metadata_patch: { tool: '_text', arg: blockText('below-zero-net', 3) },
  })
  await page.waitForFunction(() => document.body.textContent?.includes('above-zero-net line 15') && document.body.textContent?.includes('below-zero-net line 3'))
  await settle(log)
  const markerTopInRowAfterZeroNet = await log.evaluate((scroller) => {
    const row = scroller.querySelector('[data-chat-item-key^="activity:"]')
    const m = scroller.querySelector('[data-tool-id="call-marker"]')
    const scale = scroller.offsetHeight > 0 ? scroller.getBoundingClientRect().height / scroller.offsetHeight : 1
    return (m.getBoundingClientRect().top - row.getBoundingClientRect().top) / scale
  })
  assert.ok(
    markerTopInRowAfterZeroNet - markerTopInRowBeforeZeroNet >= 40,
    `${label}: positive control — expected marker's offset inside row to move >=40px during zero-net-height shift, moved ${markerTopInRowAfterZeroNet - markerTopInRowBeforeZeroNet}px`,
  )
  const yAfterZeroNet = await markerCssY()
  assert.ok(
    Math.abs(yAfterZeroNet - baselineY) <= 1.0,
    `${label}: zero-net-height (+above/-below) shift drifted marker from ${baselineY.toFixed(2)} to ${yAfterZeroNet?.toFixed(2)} CSS px`,
  )

  // 4. Merged repeat tlda/thread call: must retain exact DOM host, never flash
  //    "loading...", and keep marker within <= 1.0 CSS px!
  const beforeOpJson = await log.locator('.semantic-operation-body').first().getAttribute('data-semantic-operation')
  setThreadHits(makeThreadHits(10))
  emitEvent(makeEvent(50, 'activity', 'thread', {
    tool: 'mcp__tlda__thread',
    correlationId: 'call-thread-2',
    input: { agent: worker.id, limit: 20, before: '2026-06-01T12:00:00Z' },
  }))
  await log.locator('.semantic-operation-body').first().evaluate((el) => el.getAttribute('data-semantic-operation'))
  await page.waitForFunction(({ prev }) => {
    const logs = [...document.querySelectorAll('[data-shape-id="shape:scroll"] .fleet-chat-log')]
    const visible = logs.find(l => l.offsetHeight > 0) || logs[0]
    const el = visible?.querySelector('.semantic-operation-body')
    return Boolean(el && el.getAttribute('data-semantic-operation') !== prev)
  }, { prev: beforeOpJson })
  await page.waitForTimeout(120)
  await settle(log)
  const retention = await log.evaluate((scroller) => {
    const body = scroller.querySelector('.semantic-operation-body')
    return {
      retained: body?.__scrollPhysicsIdentityToken === 'retained-thread-host',
      hasLoadingStatus: Boolean(body?.querySelector('.semantic-operation-status')),
      hasThreadRows: Boolean(body?.querySelector('.tool-pretty-thread .chat-line')),
      updatedOp: body?.getAttribute('data-semantic-operation') || '',
    }
  })
  assert.equal(retention.retained, true, `${label}: merged tlda/thread card must retain its DOM host and React root`)
  assert.equal(retention.hasLoadingStatus, false, `${label}: merged tlda/thread refresh must not render a loading status flash`)
  assert.equal(retention.hasThreadRows, true, `${label}: merged tlda/thread card must keep rendered thread rows visible`)
  assert.ok(retention.updatedOp.includes('_semanticInspectedPages'), `${label}: positive control — merged thread descriptor must carry _semanticInspectedPages`)
  const yAfterThreadMerge = await markerCssY()
  assert.ok(
    Math.abs(yAfterThreadMerge - baselineY) <= 1.0,
    `${label}: merged tlda/thread update drifted marker from ${baselineY.toFixed(2)} to ${yAfterThreadMerge?.toFixed(2)} CSS px`,
  )
}

test('desktop (z=1): straddling live activity card stays within 1 CSS px across bottom appends, above growth, zero-net shift, and merged thread updates', async (t) => {
  await verifyStillnessSuite(t, { viewport: { width: 1024, height: 830 }, zoom: 1 }, 'desktop z=1')
})

test('desktop zoomed canvas (z=0.75): coordinate unity holds straddling live activity card within 1 CSS px', async (t) => {
  await verifyStillnessSuite(t, { viewport: { width: 1024, height: 830 }, zoom: 0.75 }, 'desktop z=0.75')
})

test('mobile viewport (390x844, touch): straddling live activity card holds within 1 CSS px across appends and merged thread updates', async (t) => {
  await verifyStillnessSuite(t, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, zoom: 1 }, 'mobile 390x844')
})
