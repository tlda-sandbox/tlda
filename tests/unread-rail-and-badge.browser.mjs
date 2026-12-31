// Run after a vite build (needs dist/ + Chromium):
// CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --import tsx --test tests/unread-rail-and-badge.browser.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

test('Chromium E2E: 3-state feathered rail (single+multi, press and drag, 0px stillness, light+dark), 14d badge window, and Inbox Mark all read', async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  })
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 })
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await browser.close(); room.close() })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)

  const project = 'control'
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const shotDir = process.env.TLDA_SCREENSHOT_DIR || ''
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

  const now = Date.now()
  const actor = { id: 'fleet:control', name: 'control', friendly_name: 'control', human: true, status: 'idle', labels: [] }
  const alpha = { id: 'fleet:alpha', name: 'alpha-agent', friendly_name: 'alpha-agent', status: 'idle', _ts: now - 1000, last_active: new Date(now - 1000).toISOString(), labels: [] }
  const beta = { id: 'fleet:beta', name: 'beta-agent', friendly_name: 'beta-agent', status: 'idle', _ts: now - 5000, last_active: new Date(now - 5000).toISOString(), labels: [] }
  const delta = { id: 'fleet:delta', name: 'delta-agent', friendly_name: 'delta-agent', status: 'idle', _ts: now - 7000, last_active: new Date(now - 7000).toISOString(), labels: [] }
  const gamma = { id: 'fleet:gamma', name: 'gamma-agent', friendly_name: 'gamma-agent', status: 'idle', _ts: now - 9000, last_active: new Date(now - 9000).toISOString(), labels: [] }
  const agents = [actor, alpha, beta, delta, gamma]

  let markedAllRead = false
  const storedPrefs = {}
  const makeEvents = () => [
    {
      id: 101,
      type: 'chat',
      from_id: 'fleet:alpha',
      fromName: 'alpha-agent',
      fromNameNow: 'alpha-agent',
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: 'Alpha unread ping: please review the theorem proof in section 3.',
      timestamp: new Date(now - 60_000).toISOString(),
      read: markedAllRead,
      readers: markedAllRead ? ['fleet:control'] : [],
      readBy: markedAllRead ? 1 : 0,
      recipientCount: 1,
    },
    {
      id: 102,
      type: 'chat',
      from_id: 'fleet:beta',
      fromName: 'beta-agent',
      fromNameNow: 'beta-agent',
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: 'Beta unread ping: build finished cleanly on QTM.',
      timestamp: new Date(now - 120_000).toISOString(),
      read: markedAllRead,
      readers: markedAllRead ? ['fleet:control'] : [],
      readBy: markedAllRead ? 1 : 0,
      recipientCount: 1,
    },
    {
      id: 106,
      type: 'chat',
      from_id: 'fleet:delta',
      fromName: 'delta-agent',
      fromNameNow: 'delta-agent',
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: 'Delta unread ping: second background unread sender for cross-panel dedup check.',
      timestamp: new Date(now - 150_000).toISOString(),
      read: markedAllRead,
      readers: markedAllRead ? ['fleet:control'] : [],
      readBy: markedAllRead ? 1 : 0,
      recipientCount: 1,
    },
    {
      id: 103,
      type: 'chat',
      from_id: 'fleet:gamma',
      fromName: 'gamma-agent',
      fromNameNow: 'gamma-agent',
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: 'Gamma chat line 1 — background message under the top-left unread rail so we can verify legibility and soft feathered blur over real text.',
      timestamp: new Date(now - 180_000).toISOString(),
      read: true,
      readers: ['fleet:control'],
      readBy: 1,
      recipientCount: 1,
    },
    {
      id: 104,
      type: 'chat',
      from_id: 'fleet:gamma',
      fromName: 'gamma-agent',
      fromNameNow: 'gamma-agent',
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: 'Gamma chat line 2 — second paragraph of conversation sitting behind the overlay rail to test backdrop blur and text halo contrast in light and dark themes.',
      timestamp: new Date(now - 170_000).toISOString(),
      read: true,
      readers: ['fleet:control'],
      readBy: 1,
      recipientCount: 1,
    },
    {
      id: 105,
      type: 'chat',
      from_id: 'fleet:gamma',
      fromName: 'gamma-agent',
      fromNameNow: 'gamma-agent',
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: 'Gamma chat line 3 — checking scroll stability and zero layout shift when toggling folded, compact, and enlarged.',
      timestamp: new Date(now - 160_000).toISOString(),
      read: true,
      readers: ['fleet:control'],
      readBy: 1,
      recipientCount: 1,
    },
  ]

  const requests = []
  let fleetWs = null
  await page.routeWebSocket('**/*', (ws) => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-' + project) {
      room.handleSocketConnect({ sessionId: project, socket: { readyState: 1, send: (d) => ws.send(d), close: () => ws.close() } })
      ws.onMessage((d) => room.handleSocketMessage(project, String(d)))
      ws.onClose(() => room.handleSocketClose(project))
    } else if (path === '/ws/fleet') {
      fleetWs = ws
      ws.onMessage((raw) => {
        const msg = JSON.parse(raw)
        requests.push(msg)
        if (msg.type === 'subscribe-filter' && msg.subId) {
          const all = makeEvents()
          const f = JSON.stringify(msg.filter || [])
          let matched = all
          if (f.includes('gamma-agent')) {
            matched = all.filter((e) => e.from_id === 'fleet:gamma')
          } else if (f.includes('alpha-agent')) {
            matched = all.filter((e) => e.from_id === 'fleet:alpha')
          } else {
            matched = all.filter((e) => e.recipients.includes('fleet:control'))
          }
          ws.send(JSON.stringify({
            event: 'filter-events',
            data: { subId: msg.subId, events: matched, hasMore: false, nextCursor: null },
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
        if (msg.type === 'unread-count') {
          return reply({ agent: msg.agent, count: markedAllRead ? 0 : 3, window_days: msg.window_days ?? 14 })
        }
        if (msg.type === 'prefs-get-all') return reply({ ...storedPrefs })
        if (msg.type === 'prefs-set') {
          storedPrefs[msg.key] = msg.value
          return reply({ ok: true })
        }
        if (msg.type === 'mark-all-read') {
          markedAllRead = true
          ws.send(JSON.stringify({ event: 'read-receipt', data: { agent: msg.agent, all: true, count: 3 } }))
          return reply({ ok: true, count: 3 })
        }
        reply({})
      })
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

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-control')
    localStorage.setItem('fleet-hud-expanded', '1')
    window.__badgeLog = []
    Object.defineProperty(navigator, 'setAppBadge', {
      configurable: true,
      value: async (n) => { window.__badgeLog.push({ op: 'set', n }) },
    })
    Object.defineProperty(navigator, 'clearAppBadge', {
      configurable: true,
      value: async () => { window.__badgeLog.push({ op: 'clear' }) },
    })
  })

  page.on('pageerror', (err) => console.log('[pageerror]', String(err && err.message || err).slice(0, 300)))
  await page.goto(origin + '/?project=control&pw=1&name=control', { timeout: 60000 })
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 45000 })
  await page.waitForFunction(() => {
    const shapes = window.__tldraw_editor__.getCurrentPageShapes()
    return shapes.some((s) => s.type === 'fleet-chat') && shapes.some((s) => s.type === 'fleet-inbox')
  }, null, { timeout: 15000 })

  // Arrange two real HUD chats + the real HUD Inbox cleanly inside the HUD band.
  const panelIds = await page.evaluate(async () => {
    const editor = window.__tldraw_editor__
    const shapes = editor.getCurrentPageShapes()
    const chats = shapes.filter((s) => s.type === 'fleet-chat')
    const inbox = shapes.find((s) => s.type === 'fleet-inbox')
    const hudCam = editor.getViewport('wm:fleet-hud').camera
    const baseX = -hudCam.x + 40 / hudCam.z
    const baseY = -hudCam.y + 40 / hudCam.z
    const toDelete = shapes.filter((s) => (s.type === 'fleet-agents' || s.type === 'fleet-search' || s.type === 'fleet-docview')).map((s) => s.id)
    if (toDelete.length) editor.deleteShapes(toDelete)
    const chat1Id = chats[0].id
    let chat2Id = chats[1]?.id
    editor.updateShape({
      id: chat1Id,
      type: 'fleet-chat',
      x: baseX,
      y: baseY,
      props: { w: 380, h: 360, filter: [[['to', 'gamma-agent']], [['from', 'gamma-agent']]] },
    })
    if (chat2Id) {
      editor.updateShape({
        id: chat2Id,
        type: 'fleet-chat',
        x: baseX + 396,
        y: baseY,
        props: { w: 380, h: 360, filter: [[['to', 'alpha-agent']], [['from', 'alpha-agent']]] },
      })
    } else {
      chat2Id = 'shape:chat-2'
      editor.createShape({
        id: chat2Id,
        type: 'fleet-chat',
        x: baseX + 396,
        y: baseY,
        props: { w: 380, h: 360, deviceId: 'device-control', userId: 'fleet:control', filter: [[['to', 'alpha-agent']], [['from', 'alpha-agent']]] },
      })
    }
    editor.updateShape({
      id: inbox.id,
      type: 'fleet-inbox',
      x: baseX + 792,
      y: baseY,
      props: { w: 360, h: 360 },
    })
    return { chat1Id, chat2Id, inboxId: inbox.id }
  })

  const chat1 = page.locator(`.fleet-hud-wrap .tl-shape[data-shape-id="${panelIds.chat1Id}"] .fleet-chat-shape`).first()
  const chat2 = page.locator(`.fleet-hud-wrap .tl-shape[data-shape-id="${panelIds.chat2Id}"] .fleet-chat-shape`).first()
  const inbox1 = page.locator(`.fleet-hud-wrap .tl-shape[data-shape-id="${panelIds.inboxId}"] .fleet-inbox-shape`).first()
  await chat1.waitFor()
  await chat2.waitFor()
  await inbox1.waitFor()

  const rail1 = chat1.locator('.fleet-unread-agent-rail')
  const rail2 = chat2.locator('.fleet-unread-agent-rail')

  // Helper to toggle the real PrefsTab "Unread sender rail" setting via the UI.
  const setUnreadRailPrefViaUi = async (buttonLabel) => {
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: true } }))
    })
    const prefsTabBtn = page.locator('.doc-panel-tab--gear').first()
    await prefsTabBtn.waitFor()
    await prefsTabBtn.click()
    const chatSection = page.locator('#prefs-section-chat-activity')
    const sectionHeader = page.locator('button[aria-controls="prefs-section-chat-activity"]').first()
    await sectionHeader.waitFor()
    if ((await sectionHeader.getAttribute('aria-expanded')) !== 'true') {
      await sectionHeader.click()
    }
    const group = chatSection.locator('[role="group"][aria-label="Unread sender rail"]')
    await group.waitFor()
    await group.getByRole('button', { name: buttonLabel, exact: true }).click()
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: false } }))
    })
    await page.waitForTimeout(120)
  }

  // 1a. Default pref ('single' = "Single chat only"): on 2-chat desktop, rail is hidden on BOTH chats
  //     and NO unread-rail subscription is opened.
  await page.waitForTimeout(300)
  assert.equal(await rail1.count(), 0, 'default Single chat only hides rail on chat-1 in 2-chat layout')
  assert.equal(await rail2.count(), 0, 'default Single chat only hides rail on chat-2 in 2-chat layout')
  const subsInTwoChatDefault = requests.filter((r) => r.type === 'subscribe-filter' && r.window === 60 && JSON.stringify(r.filter) === JSON.stringify([[['to', 'control']]]))
  assert.equal(subsInTwoChatDefault.length, 0, 'default Single chat only skips unread-rail subscription on 2-chat layout')

  // 1b. Removing chat-2 leaves a 1-chat layout: rail automatically appears on chat-1 (folded, toned down).
  await page.evaluate((id) => { window.__tldraw_editor__.deleteShapes([id]) }, panelIds.chat2Id)
  await rail1.waitFor()
  assert.equal(await rail1.getAttribute('data-rail-mode'), 'folded', 'single-chat rail starts folded')
  assert.equal(await rail1.locator('.fleet-unread-rail-count').textContent(), '3', 'single-chat shows all 3 unread senders (alpha, beta, delta)')
  const chipRestOpacity = await rail1.locator('.fleet-unread-rail-chip').evaluate((el) => Number(getComputedStyle(el).opacity))
  assert.ok(chipRestOpacity <= 0.56, `folded chip rests at --ui-tone-rest (~0.55), got ${chipRestOpacity}`)

  // 1c. Recreate chat-2 (open to alpha-agent) -> in 'single' mode rail hides again.
  await page.evaluate(({ id, chat1Id }) => {
    const editor = window.__tldraw_editor__
    const c1 = editor.getShape(chat1Id)
    editor.createShape({
      id,
      type: 'fleet-chat',
      x: c1.x + 396,
      y: c1.y,
      props: { w: 380, h: 360, deviceId: 'device-control', userId: 'fleet:control', filter: [[['to', 'alpha-agent']], [['from', 'alpha-agent']]] },
    })
  }, { id: panelIds.chat2Id, chat1Id: panelIds.chat1Id })
  await chat2.waitFor()
  await page.waitForFunction(() => document.querySelectorAll('.fleet-unread-agent-rail').length === 0, null, { timeout: 5000 })

  // 1d. Switch Prefs -> "All chats": rail appears on BOTH chats with IDENTICAL cross-panel deduplicated count!
  await setUnreadRailPrefViaUi('All chats')
  await rail1.waitFor()
  await rail2.waitFor()
  assert.equal(await rail1.getAttribute('data-rail-mode'), 'folded', 'chat-1 starts folded in All chats mode')
  assert.equal(await rail2.getAttribute('data-rail-mode'), 'folded', 'chat-2 starts folded in All chats mode')
  // Wait for chat-2 to load alpha's unread message and broadcast it to the shared cross-panel registry.
  await page.waitForFunction(() => {
    const counts = [...document.querySelectorAll('.fleet-unread-rail-count')].map((el) => el.textContent)
    return counts.length === 2 && counts[0] === '2' && counts[1] === '2'
  }, null, { timeout: 5000 })
  assert.equal(await rail1.locator('.fleet-unread-rail-count').textContent(), '2', 'chat-1 excludes alpha displayed in chat-2 -> shows 2 (beta + delta)')
  assert.equal(await rail2.locator('.fleet-unread-rail-count').textContent(), '2', 'chat-2 excludes displayed alpha -> agrees with chat-1 on 2 (beta + delta)')

  // Verify 14-day unread-count window was requested by installUnreadAppBadge.
  await page.waitForFunction(() => window.__badgeLog.some((e) => e.op === 'set' && e.n === 3), null, { timeout: 5000 })
  const unreadCountReq = requests.find((r) => r.type === 'unread-count')
  assert.ok(unreadCountReq, 'unread-count WS request fired')
  assert.equal(unreadCountReq.window_days, 14, 'badge requests 14-day window')

  // Verify feathered ::before styles in folded mode.
  const foldedBefore = await rail1.evaluate((el) => {
    const cs = getComputedStyle(el, '::before')
    return { bg: cs.backgroundColor, blur: cs.backdropFilter, mask: cs.maskImage || cs.webkitMaskImage }
  })
  assert.match(foldedBefore.blur, /blur\(/, `folded ::before uses backdrop blur: ${JSON.stringify(foldedBefore)}`)
  assert.match(foldedBefore.mask, /linear-gradient/, `folded ::before uses feathered gradient mask: ${JSON.stringify(foldedBefore)}`)

  const scrollerBefore = await chat1.locator('.fleet-chat-log').evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, height: r.height, scrollTop: el.scrollTop }
  })

  if (shotDir) await page.screenshot({ path: `${shotDir}/rail-dark-folded.png` })

  // Three presses at one point go through the sizes and back, with "• 3" and
  // every part of the toggle in the same place throughout.
  const controlBoxes = () => rail1.locator('.fleet-unread-rail-header button, .fleet-unread-rail-chip > span')
    .evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height] }))
  // Folded, only "• 3" shows until somebody points at it.
  const chip = await rail1.locator('.fleet-unread-rail-chip').boundingBox()
  assert.equal(await rail1.locator('.fleet-unread-rail-btn:visible').count(), 0)
  await page.mouse.move(chip.x + chip.width / 2, chip.y + chip.height / 2)
  const foldedBoxes = await controlBoxes()
  assert.equal(await rail1.locator('.fleet-unread-rail-btn:visible').count(), 3)
  assert.deepEqual(foldedBoxes[0], [chip.x, chip.y, chip.width, chip.height], '"• 3" stays put as the sizes come in')
  for (const size of ['compact', 'enlarged', 'folded']) {
    await page.mouse.down()
    await page.mouse.up()
    await chat1.locator(`.fleet-unread-agent-rail[data-rail-mode="${size}"]`).waitFor()
    assert.deepEqual(await controlBoxes(), foldedBoxes, `controls stay put when ${size}`)
  }

  // 2. Click folded chip -> Compact; assert 0px scroller shift.
  await rail1.locator('.fleet-unread-rail-chip').hover()
  await rail1.locator('[data-rail-action="compact"]').click()
  assert.equal(await rail1.getAttribute('data-rail-mode'), 'compact')
  assert.equal(await rail1.locator('.fleet-agents-col-name').count(), 2)
  const scrollerCompact = await chat1.locator('.fleet-chat-log').evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, height: r.height, scrollTop: el.scrollTop }
  })
  assert.equal(scrollerCompact.top, scrollerBefore.top, '0px scroller top shift on folded -> compact')
  assert.equal(scrollerCompact.scrollTop, scrollerBefore.scrollTop, '0px scrollTop shift on folded -> compact')

  // A press on a name takes this chat to that person, makes no second chat, and
  // moves nothing under the pointer. Half-written words stay with whom they were for.
  const chat1Filter = () => page.evaluate((id) => JSON.stringify(window.__tldraw_editor__.getShape(id).props.filter), panelIds.chat1Id)
  const chatCount = () => page.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes().filter((s) => s.type === 'fleet-chat').length)
  const railNames = () => rail1.locator('.fleet-agents-col-name').evaluateAll((els) => els.map((el) => [el.dataset.agentName, el.getBoundingClientRect().y]))
  const composer = chat1.locator('textarea').first()
  const gammaFilter = await chat1Filter()
  const chatsBefore = await chatCount()
  await composer.fill('half a note for gamma')
  const namesBefore = await railNames()
  await rail1.locator('[data-agent-name="beta-agent"]').click()
  await page.waitForFunction((id) => JSON.stringify(window.__tldraw_editor__.getShape(id).props.filter).includes('beta-agent'), panelIds.chat1Id)
  assert.ok(!(await chat1Filter()).includes('gamma-agent'), 'the chat is with beta alone')
  await page.waitForFunction((el) => el.value === '', await composer.elementHandle())
  assert.equal(await chatCount(), chatsBefore, 'a press makes no chat')
  assert.deepEqual(await railNames(), namesBefore, 'names stay where they are under the pointer')
  await page.evaluate(([id, filter]) => { window.__tldraw_editor__.updateShape({ id, type: 'fleet-chat', props: { filter: JSON.parse(filter) } }) }, [panelIds.chat1Id, gammaFilter])
  await page.waitForFunction((el) => el.value === 'half a note for gamma', await composer.elementHandle())
  await composer.fill('')
  await page.waitForFunction(() => document.querySelectorAll('.fleet-unread-rail-count')[0]?.textContent === '2')

  if (shotDir) await page.screenshot({ path: `${shotDir}/rail-dark-compact.png` })

  // 3. Click Enlarge -> Enlarged, assert 0px scroller shift.
  await rail1.locator('[data-rail-action="enlarged"]').click()
  assert.equal(await rail1.getAttribute('data-rail-mode'), 'enlarged')
  const enlargedRowH = await rail1.locator('.fleet-unread-rail-row').first().evaluate((el) => el.getBoundingClientRect().height)
  assert.equal(enlargedRowH, 26, 'a mouse gets short rows, so more of them fit')
  const scrollerEnlarged = await chat1.locator('.fleet-chat-log').evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, height: r.height, scrollTop: el.scrollTop }
  })
  assert.equal(scrollerEnlarged.top, scrollerBefore.top, '0px scroller top shift on compact -> enlarged')

  if (shotDir) await page.screenshot({ path: `${shotDir}/rail-dark-enlarged.png` })

  // 4. Real drag-and-drop from Enlarged automatically steps back to Compact resting state.
  const nameBox = await rail1.locator('[data-agent-name="beta-agent"]').boundingBox()
  assert.ok(nameBox)
  await page.mouse.move(nameBox.x + nameBox.width / 2, nameBox.y + nameBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(nameBox.x + 140, nameBox.y + 80, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(150)
  assert.equal(await rail1.getAttribute('data-rail-mode'), 'compact', 'completing drag from enlarged steps back to compact resting state')

  // 5. Switch Prefs -> "Off": rail hides on BOTH chats; switching back to "All chats" restores them.
  await setUnreadRailPrefViaUi('Off')
  await page.waitForFunction(() => document.querySelectorAll('.fleet-unread-agent-rail').length === 0, null, { timeout: 5000 })
  await setUnreadRailPrefViaUi('All chats')
  await rail1.waitFor()
  await rail2.waitFor()

  // 6. Inbox `Mark all read` clears Inbox unread total, leaves both rails a faint dot, and drops app badge to 0.
  const markAllBtn = inbox1.locator('.fleet-inbox-mark-all-read')
  await markAllBtn.waitFor()
  assert.equal(await inbox1.locator('.fleet-inbox-unread-total').textContent(), '3')
  await markAllBtn.click()

  await page.waitForFunction(() => document.querySelectorAll('.fleet-unread-rail-chip[data-nobody]').length === 2, null, { timeout: 5000 })
  assert.equal(await inbox1.locator('.fleet-inbox-unread-total').count(), 0, 'Inbox unread badge clears to 0')
  assert.equal(await inbox1.locator('.fleet-inbox-mark-all-read').count(), 0, 'Mark all read button hides once all read')
  assert.ok(requests.some((r) => r.type === 'mark-all-read' && r.agent === 'fleet:control'), 'mark-all-read WS RPC sent')
  assert.ok(requests.some((r) => r.type === 'prefs-set' && r.key === 'fleet-unread-rail-mode' && r.value === 'off'), 'prefs-set sent for fleet-unread-rail-mode')
  await page.waitForFunction(() => window.__badgeLog.some((e) => e.op === 'clear' || (e.op === 'set' && e.n === 0)), null, { timeout: 5000 })
  assert.ok(fleetWs, 'fleet WS was active')
})
