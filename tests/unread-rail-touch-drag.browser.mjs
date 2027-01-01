// Run after a vite build (needs dist/ + Chromium):
// CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --import tsx --test tests/unread-rail-touch-drag.browser.mjs
//
// Real touch drags (CDP Input.dispatchTouchEvent, pointerType 'touch') of the
// top-left unread-sender rail names, starting from the left, center, and right
// of each name pill, in compact and enlarged modes, on the document HUD and on
// the index StandaloneChatPanel. Every drag must open the filter overlay
// mid-drag without moving the chat scroller (0px), commit the dragged agent's
// filter on drop, and (from enlarged) step the rail back to compact.
//
// Counterfactual instrument: each drag starts moving within ~150ms of
// touch-down, and an in-page probe records the down-to-first-5px-move time per
// gesture. The pre-fix 220ms hold path aborts on ANY >=5px move before 220ms,
// so these gestures cannot pass on hold-path code.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const CHROMIUM = process.env.CHROMIUM_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const UNREAD_IDS = ['alpha', 'beta', 'delta', 'epsilon', 'zeta', 'eta']
const unreadName = (id) => `${id}-agent`
const unreadFleetId = (id) => `fleet:${id}`

function makeScenario(now) {
  const actor = { id: 'fleet:control', name: 'control', friendly_name: 'control', human: true, status: 'idle', labels: [] }
  const agents = [actor]
  const events = []
  UNREAD_IDS.forEach((id, i) => {
    const ts = now - (i + 1) * 20_000
    agents.push({ id: unreadFleetId(id), name: unreadName(id), friendly_name: unreadName(id), status: 'idle', _ts: ts, last_active: new Date(ts).toISOString(), labels: [] })
    events.push({
      id: 101 + i,
      type: 'chat',
      from_id: unreadFleetId(id),
      fromName: unreadName(id),
      fromNameNow: unreadName(id),
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: `${unreadName(id)} unread ping ${i + 1}: background message for the touch-drag rail.`,
      timestamp: new Date(now - (i + 1) * 60_000).toISOString(),
      read: false,
      readers: [],
      readBy: 0,
      recipientCount: 1,
    })
  })
  const gammaTs = now - 300_000
  agents.push({ id: 'fleet:gamma', name: 'gamma-agent', friendly_name: 'gamma-agent', status: 'idle', _ts: gammaTs, last_active: new Date(gammaTs).toISOString(), labels: [] })
  for (let i = 0; i < 3; i++) {
    events.push({
      id: 201 + i,
      type: 'chat',
      from_id: 'fleet:gamma',
      fromName: 'gamma-agent',
      fromNameNow: 'gamma-agent',
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: `Gamma chat line ${i + 1} — read background conversation shown in the panel while the rail floats over it.`,
      timestamp: new Date(now - (200 + i * 10) * 1000).toISOString(),
      read: true,
      readers: ['fleet:control'],
      readBy: 1,
      recipientCount: 1,
    })
  }
  return { actor, agents, events }
}

// Server-side filter dispatch: a filter naming agents returns their events,
// the to-me rail subscription returns everything to control, and the open
// background conversation — the index chat's default dm-control view or an
// unfiltered subscription — returns only the read gamma background, so the
// rail starts with all six unread senders (the chat must not display them,
// or the rail correctly excludes them as already on screen).
function eventsForFilter(filter, events) {
  const f = JSON.stringify(filter || [])
  const named = [...UNREAD_IDS.map(unreadName), 'gamma-agent'].filter((n) => f.includes(n))
  if (named.length) return events.filter((e) => named.includes(e.fromName))
  if (f === JSON.stringify([[['dm', 'control']]])) return events.filter((e) => e.from_id === 'fleet:gamma')
  if (Array.isArray(filter) && filter.length > 0) return events.filter((e) => e.recipients.includes('fleet:control'))
  return events.filter((e) => e.from_id === 'fleet:gamma')
}

function handleFleetSocket(ws, requests, actor, agents, events) {
  ws.onMessage((raw) => {
    const msg = JSON.parse(raw)
    requests.push(msg)
    if (msg.type === 'subscribe-filter' && msg.subId) {
      ws.send(JSON.stringify({
        event: 'filter-events',
        data: { subId: msg.subId, events: eventsForFilter(msg.filter, events), hasMore: false, nextCursor: null },
      }))
      if (msg.id) ws.send(JSON.stringify({ id: msg.id, result: { ok: true, subId: msg.subId } }))
      return
    }
    if (!msg.id) return
    const reply = (result) => ws.send(JSON.stringify({ id: msg.id, result }))
    if (msg.type === 'login') return reply(actor)
    if (msg.type === 'register') return reply({ agent: actor })
    if (msg.type === 'agents-page') return reply({ agents, totals: { total: agents.length, awake: agents.length } })
    if (msg.type === 'tasks-page') return reply({ tasks: [] })
    if (msg.type === 'items') return reply({ items: [] })
    if (msg.type === 'unread-count') return reply({ agent: msg.agent, count: UNREAD_IDS.length, window_days: msg.window_days ?? 14 })
    if (msg.type === 'prefs-get-all') return reply({})
    if (msg.type === 'prefs-set') return reply({ ok: true })
    reply({})
  })
}

async function installTouchProbe(page) {
  await page.addInitScript(() => {
    window.__touchDragProbe = []
    const downs = new Map()
    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return
      downs.set(e.pointerId, { t: performance.now(), x: e.clientX, y: e.clientY, moved: false })
    }, { capture: true })
    document.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'touch') return
      const d = downs.get(e.pointerId)
      if (!d || d.moved) return
      if (Math.abs(e.clientX - d.x) >= 5 || Math.abs(e.clientY - d.y) >= 5) {
        d.moved = true
        window.__touchDragProbe.push(Math.round((performance.now() - d.t) * 10) / 10)
      }
    }, { capture: true })
  })
}

// Touch-down then immediate movement toward the drop point, held down so the
// caller can assert the mid-drag state (filter overlay open, scroller still)
// before releasing with touchEnd.
async function touchMoveSteps(cdp, page, x0, y0, x1, y1, steps = 6) {
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(x0 + ((x1 - x0) * i) / steps), y: Math.round(y0 + ((y1 - y0) * i) / steps), id: 1 }],
    })
    await page.waitForTimeout(12)
  }
}

async function touchDragHold(cdp, page, x0, y0, x1, y1, steps = 10, sideways = false) {
  // The enlarged list scrolls up and down, so a name leaves it sideways first.
  const out = sideways ? 4 : 0
  const side = x0 + (x1 < x0 ? -60 : 60)
  const at = (i) => i <= out
    ? { x: Math.round(x0 + ((side - x0) * i) / out), y: Math.round(y0) }
    : { x: Math.round((out ? side : x0) + ((x1 - (out ? side : x0)) * (i - out)) / (steps - out)), y: Math.round(y0 + ((y1 - y0) * (i - out)) / (steps - out)) }
  // Pipeline touch-down plus the first moves with no awaits between them:
  // serial awaited CDP sends idle 140-600ms each under load, which would push
  // the first move past the 220ms the probe races. Pipelined, the first move
  // lands ~10ms after touch-down (measured), so hold-path code would abort it.
  const burst = 3
  await Promise.all([
    cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(x0), y: Math.round(y0), id: 1 }] }),
    ...Array.from({ length: burst }, (_, k) => {
      const i = k + 1
      return cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ ...at(i), id: 1 }],
      })
    }),
  ])
  for (let i = burst + 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ ...at(i), id: 1 }],
    })
    await page.waitForTimeout(12)
  }
}

async function touchEnd(cdp) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

async function scrollerGeometry(scroller) {
  return scroller.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, height: r.height, scrollTop: el.scrollTop }
  })
}

// Drags the rail's first name pill from left/center/right (`where`) to the
// chat body, asserting the mid-drag overlay, 0px scroller shift, and the
// immediate-movement probe, then runs the surface's drop-commit check.
async function dragRailNameFrom({ page, cdp, chat, rail, where, commitCheck }) {
  const pill = rail.locator('.fleet-agents-col-name').first()
  await pill.waitFor({ state: 'visible' })
  const name = await pill.getAttribute('data-agent-name')
  assert.ok(name, 'rail row carries data-agent-name')
  const box = await pill.boundingBox()
  assert.ok(box, `pill ${name} has a box`)
  const sx = where === 'left' ? box.x + 3 : where === 'right' ? box.x + box.width - 3 : box.x + box.width / 2
  const sy = box.y + box.height / 2
  const chatBox = await chat.boundingBox()
  assert.ok(chatBox, 'chat has a box')
  const dx = chatBox.x + chatBox.width * 0.55
  const dy = chatBox.y + chatBox.height * 0.45
  const scroller = chat.locator('.fleet-chat-log').first()
  const before = await scrollerGeometry(scroller)
  const probesBefore = await page.evaluate(() => window.__touchDragProbe.length)
  await touchDragHold(cdp, page, sx, sy, dx, dy, 10, (await rail.getAttribute('data-rail-mode')) === 'enlarged')
  await chat.locator('.fleet-filter-mode-overlay').first().waitFor({ state: 'visible', timeout: 8000 })
  assert.deepEqual(await scrollerGeometry(scroller), before, `0px scroller shift with touch-drag overlay open (${where} of ${name})`)
  // Steer onto the DM pane so release commits a filter (a release over Send
  // would address instead), then confirm stillness through the whole gesture.
  const dmZone = chat.locator('.fleet-filter-dm-zone')
  await dmZone.waitFor({ state: 'visible', timeout: 5000 })
  const dmBox = await dmZone.boundingBox()
  assert.ok(dmBox, 'DM drop pane visible mid-drag')
  await touchMoveSteps(cdp, page, dx, dy, dmBox.x + dmBox.width / 2, dmBox.y + dmBox.height / 2, 6)
  assert.deepEqual(await scrollerGeometry(scroller), before, `0px scroller shift through touch-drag release (${where} of ${name})`)
  await touchEnd(cdp)
  await page.waitForFunction((n) => window.__touchDragProbe.length > n, probesBefore, { timeout: 5000 })
  const dt = await page.evaluate(() => window.__touchDragProbe[window.__touchDragProbe.length - 1])
  assert.ok(dt < 220, `first 5px move ${dt}ms after touch-down (< 220ms hold; ${where} of ${name})`)
  await commitCheck(name)
  return name
}

async function showAt(page, rail, size) {
  // Chromium makes no click of a tap that comes soon after a quick drag.
  await page.waitForTimeout(1200)
  await rail.locator(`[data-rail-action="${size}"]`).tap()
  await page.waitForFunction((want) => document.querySelector('.fleet-unread-agent-rail')?.dataset.railMode === want, size)
}

async function waitForRequest(requests, pred, timeoutMs = 8000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (requests.some((r, i) => pred(r, i))) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('timed out waiting for matching request')
}

test('Chromium touch: unread-rail names drag from left, center, and right in compact and enlarged on the document HUD', async (t) => {
  const browser = await chromium.launch({ executablePath: CHROMIUM })
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true })
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await browser.close(); room.close() })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)

  const project = 'control'
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const server = createServer((_req, res) => res.writeHead(404).end())
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const endpoint = { http: origin, ws: origin.replace('http:', 'ws:') }
  const config = { name: project, database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const indexHtml = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const entry = { name: project, pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'example.tex', targets: [{ texBase: 'example', pages: 1 }] }
  const { actor, agents, events } = makeScenario(Date.now())
  const requests = []
  await page.routeWebSocket('**/*', (ws) => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-' + project) {
      room.handleSocketConnect({ sessionId: project, socket: { readyState: 1, send: (d) => ws.send(d), close: () => ws.close() } })
      ws.onMessage((d) => room.handleSocketMessage(project, String(d)))
      ws.onClose(() => room.handleSocketClose(project))
    } else if (path === '/ws/fleet') {
      handleFleetSocket(ws, requests, actor, agents, events)
    } else {
      ws.close()
    }
  })
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname.replace('/docs/' + project + '/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: indexHtml })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/' + project) return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { control: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') {
      return route.fulfill({
        json: {
          source: { format: 'latex', renderer: 'latex', root: 'example.tex' },
          document: { format: 'pdf' },
          view: { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: true } },
          pages: [{ file: 'example-page-1.svg', width: 620, height: 860 }],
        },
      })
    }
    if (path === '/example-page-1.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents } })
    const asset = resolve(dist, '.' + path)
    if (asset.startsWith(dist + sep) && path.startsWith('/assets/')) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await installTouchProbe(page)
  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-control')
    localStorage.setItem('fleet-hud-expanded', '1')
  })

  page.on('pageerror', (err) => console.log('[pageerror]', String((err && err.message) || err).slice(0, 300)))
  await page.goto(origin + '/?project=control&pw=1&name=control', { timeout: 60000 })
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 45000 })
  await page.waitForFunction(() => { try { return !!window.__tldraw_editor__.getViewport('wm:fleet-hud') } catch { return false } })
  const chatId = await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const existing = editor.getCurrentPageShapes().filter((s) => String(s.type).startsWith('fleet-')).map((s) => s.id)
    if (existing.length) editor.deleteShapes(existing)
    const hudCam = editor.getViewport('wm:fleet-hud').camera
    editor.createShape({
      id: 'shape:railchat',
      type: 'fleet-chat',
      x: -hudCam.x + 60 / hudCam.z,
      y: -hudCam.y + 40 / hudCam.z,
      props: { w: 560, h: 480, deviceId: 'device-control', userId: 'fleet:control', filter: [[['to', 'gamma-agent']], [['from', 'gamma-agent']]] },
    })
    return 'shape:railchat'
  })
  const chat = page.locator(`.fleet-hud-wrap .tl-shape[data-shape-id="${chatId}"] .fleet-chat-shape`).first()
  await chat.waitFor()
  // The panels' layer settles after the chat is made: bring the chat to where the screen is now.
  await page.waitForTimeout(500)
  const placed = await chat.boundingBox()
  await page.evaluate(({ id, x, y }) => {
    const editor = window.__tldraw_editor__
    const shape = editor.getShape(id)
    const { z } = editor.getViewport('wm:fleet-hud').camera
    editor.updateShape({ id, type: shape.type, x: shape.x + (60 - x) / z, y: shape.y + (40 - y) / z })
  }, { id: chatId, x: placed.x, y: placed.y })
  await page.waitForTimeout(100)
  const rail = chat.locator('.fleet-unread-agent-rail')
  await rail.waitFor()
  assert.equal(await rail.getAttribute('data-rail-mode'), 'folded')
  await page.waitForFunction(
    (n) => document.querySelector('.fleet-unread-rail-count')?.textContent === String(n),
    UNREAD_IDS.length,
    { timeout: 10000 },
  )
  assert.equal(
    await page.evaluate(() => window.matchMedia('(any-pointer: coarse)').matches),
    true,
    'touch context trips the coarse-pointer gate for immediate drags',
  )
  const shapeBefore = await page.evaluate((id) => {
    const s = window.__tldraw_editor__.getShape(id)
    return { x: s.x, y: s.y }
  }, chatId)

  assert.equal(await rail.locator('.fleet-unread-rail-btn:visible').count(), 0, 'folded shows only the count')
  await rail.locator('[data-rail-action="next"]').tap()
  await page.waitForFunction(() => document.querySelector('.fleet-unread-agent-rail')?.dataset.railMode === 'compact')

  const pillStyle = await rail.locator('.fleet-agents-col-name').first().evaluate((el) => {
    const cs = getComputedStyle(el)
    const innerSelects = [...el.querySelectorAll('span')].map((s) => getComputedStyle(s).userSelect)
    return { touch: cs.touchAction, select: cs.userSelect, innerSelects }
  })
  assert.equal(pillStyle.touch, 'none', 'rail pills keep touch-action: none')
  assert.equal(pillStyle.select, 'none', 'rail pills suppress native selection')
  assert.ok(pillStyle.innerSelects.length > 0, 'rail pill renders name spans')
  assert.ok(pillStyle.innerSelects.every((v) => v === 'none'), 'every rail name span suppresses native selection')

  const cdp = await context.newCDPSession(page)
  const hudCommitCheck = (mode) => async (name) => {
    await page.waitForFunction(([id, n]) => {
      const f = JSON.stringify(window.__tldraw_editor__.getShape(id)?.props?.filter || [])
      return f.includes(n)
    }, [chatId, name], { timeout: 8000 })
    await page.waitForFunction(
      (n) => !document.querySelector(`.fleet-unread-agent-rail [data-agent-name="${n}"]`),
      name,
      { timeout: 8000 },
    )
    assert.equal(await rail.getAttribute('data-rail-mode'), mode, `rail lands in ${mode} after dropping ${name}`)
  }

  // A finger's press takes the chat to that person.
  const tapPill = rail.locator('.fleet-agents-col-name').first()
  const tapName = await tapPill.getAttribute('data-agent-name')
  await tapPill.tap()
  await page.waitForFunction(([id, name]) => JSON.stringify(window.__tldraw_editor__.getShape(id).props.filter).includes(name), [chatId, tapName])
  assert.equal(await page.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().filter((s) => s.type === 'fleet-chat').length), 1)

  for (const where of ['left', 'center', 'right']) {
    await dragRailNameFrom({ page, cdp, chat, rail, where, commitCheck: hudCommitCheck('compact') })
  }

  for (const where of ['left', 'center', 'right']) {
    await showAt(page, rail, 'enlarged')
    const enlargedRowH = await rail.locator('.fleet-unread-rail-row').first().evaluate((el) => el.getBoundingClientRect().height)
    assert.equal(enlargedRowH, 44, 'a finger gets tall rows')
    assert.equal(
      await rail.locator('.fleet-unread-rail-rows').evaluate((el) => getComputedStyle(el).touchAction),
      'pan-y',
      'enlarged rows scroll under a finger',
    )
    assert.equal(await rail.locator('.fleet-agents-col-name').first().evaluate((el) => getComputedStyle(el).touchAction), 'pan-y')
    await dragRailNameFrom({ page, cdp, chat, rail, where, commitCheck: hudCommitCheck('compact') })
  }

  assert.deepEqual(
    await page.evaluate((id) => {
      const s = window.__tldraw_editor__.getShape(id)
      return { x: s.x, y: s.y }
    }, chatId),
    shapeBefore,
    'touch pill drags never move the chat panel itself',
  )
})

test('Chromium touch: unread-rail names drag from left, center, and right in compact and enlarged on the index StandaloneChatPanel', async (t) => {
  const browser = await chromium.launch({ executablePath: CHROMIUM })
  const context = await browser.newContext({ viewport: { width: 390, height: 740 }, hasTouch: true, isMobile: true })
  t.after(async () => { await browser.close() })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)

  const origin = 'http://index.test'
  const endpoint = { http: origin, ws: 'ws://index.test' }
  const config = { name: 'fixture', database: endpoint, store: endpoint, pages: 'store', basePath: '/', licenseKey: '' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const html = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const documents = Object.fromEntries(Array.from({ length: 3 }, (_, i) => {
    const name = 'project-' + i
    return [name, { name, pages: 1, format: 'svg' }]
  }))
  const { actor, agents, events } = makeScenario(Date.now())
  const requests = []
  await page.routeWebSocket('**/*', (ws) => {
    const url = new URL(ws.url())
    if (url.origin !== endpoint.ws) return ws.close()
    if (url.pathname !== '/ws/fleet') return ws.close()
    handleFleetSocket(ws, requests, actor, agents, events)
  })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: html })
    if (path === '/docs/manifest.json') return route.fulfill({ json: { documents } })
    if (path === '/api/projects/book-collections') return route.fulfill({ json: { collections: [], errors: [] } })
    if (path === '/api/projects/archived') return route.fulfill({ json: { projects: [] } })
    if (path === '/api/projects') return route.fulfill({ json: { projects: Object.values(documents) } })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents } })
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await installTouchProbe(page)
  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-control')
    localStorage.setItem('tlda-theme-family', 'fog')
    localStorage.setItem('tlda-color-scheme', 'dark')
  })

  page.on('pageerror', (err) => console.log('[pageerror]', String((err && err.message) || err).slice(0, 300)))
  await page.goto(origin + '/?pw=1&name=control', { timeout: 60000 })
  const chat = page.locator('.index-top-chat .fleet-chat-shape')
  await chat.getByTitle('Edit traffic filter').waitFor({ timeout: 30000 })
  const rail = chat.locator('.fleet-unread-agent-rail')
  await rail.waitFor({ timeout: 15000 })
  assert.equal(await rail.getAttribute('data-rail-mode'), 'folded')
  await page.waitForFunction(
    (n) => document.querySelector('.fleet-unread-rail-count')?.textContent === String(n),
    UNREAD_IDS.length,
    { timeout: 10000 },
  )
  assert.equal(
    await page.evaluate(() => window.matchMedia('(any-pointer: coarse)').matches),
    true,
    'touch context trips the coarse-pointer gate for immediate drags',
  )

  assert.equal(await rail.locator('.fleet-unread-rail-btn:visible').count(), 0, 'folded shows only the count')
  await rail.locator('[data-rail-action="next"]').tap()
  await page.waitForFunction(() => document.querySelector('.fleet-unread-agent-rail')?.dataset.railMode === 'compact')

  // The index panel lives outside .tl-container, so this is where the rail's
  // own selection suppression has to hold.
  const pillStyle = await rail.locator('.fleet-agents-col-name').first().evaluate((el) => {
    const cs = getComputedStyle(el)
    const innerSelects = [...el.querySelectorAll('span')].map((s) => getComputedStyle(s).userSelect)
    return { touch: cs.touchAction, select: cs.userSelect, innerSelects }
  })
  assert.equal(pillStyle.touch, 'none', 'index rail pills keep touch-action: none')
  assert.equal(pillStyle.select, 'none', 'index rail pills suppress native selection')
  assert.ok(pillStyle.innerSelects.length > 0, 'index rail pill renders name spans')
  assert.ok(pillStyle.innerSelects.every((v) => v === 'none'), 'every index rail name span suppresses native selection')

  const cdp = await context.newCDPSession(page)
  // A re-dragged agent must produce a FRESH subscription: only requests that
  // arrive after the previous drop count toward the next commit check.
  let seenRequests = 0
  const indexCommitCheck = (mode) => async (name) => {
    const from = seenRequests
    await waitForRequest(requests, (r, i) => i >= from && r.type === 'subscribe-filter' && JSON.stringify(r.filter || []).includes(name))
    seenRequests = requests.length
    await page.waitForFunction(
      (n) => !document.querySelector(`.fleet-unread-agent-rail [data-agent-name="${n}"]`),
      name,
      { timeout: 8000 },
    )
    assert.equal(await rail.getAttribute('data-rail-mode'), mode, `index rail lands in ${mode} after dropping ${name}`)
  }

  // A finger's press takes the chat to that person.
  const tapPill = rail.locator('.fleet-agents-col-name').first()
  const tapName = await tapPill.getAttribute('data-agent-name')
  seenRequests = requests.length
  await tapPill.tap()
  await indexCommitCheck('compact')(tapName)

  for (const where of ['left', 'center', 'right']) {
    await dragRailNameFrom({ page, cdp, chat, rail, where, commitCheck: indexCommitCheck('compact') })
  }

  for (const where of ['left', 'center', 'right']) {
    await showAt(page, rail, 'enlarged')
    await dragRailNameFrom({ page, cdp, chat, rail, where, commitCheck: indexCommitCheck('compact') })
  }
})
