// Run after a vite build (needs dist/ + Chromium):
// CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
//   TLDA_SCREENSHOT_DIR=/tmp/theme-shots \
//   node --import tsx --test tests/theme-differentiation.browser.mjs
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'
import { buildDaemonActivityRecord } from '../server/lib/daemon-activity-ingest.mjs'

const SCHEMES = [
  { slug: 'one-light', family: '', dark: false },
  { slug: 'one-dark', family: '', dark: true },
  { slug: 'fog-light', family: 'fog', dark: false },
  { slug: 'fog-dark', family: 'fog', dark: true },
  { slug: 'warm-light', family: 'warm', dark: false },
  { slug: 'warm-dark', family: 'warm', dark: true },
  { slug: 'power-light', family: 'power', dark: false },
  { slug: 'power-dark', family: 'power', dark: true },
]

// Transparent Cairo-style SVG slide page (no opaque white backdrop) so One Light's
// glare-free non-white canvas and dark themes' Cairo ink mapping both show cleanly.
const TRANSPARENT_SLIDE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860" width="620" height="860">
  <g fill="rgb(0%, 0%, 0%)" font-family="Georgia, 'Times New Roman', serif">
    <text x="48" y="88" font-size="28" font-weight="600">Chapter 4: Theme &amp; Contrast</text>
    <line x1="48" y1="104" x2="572" y2="104" stroke="rgb(0%, 0%, 0%)" stroke-width="1" opacity="0.35" />
    <text x="48" y="148" font-size="16">Transparent slide and chapter pages inherit the workspace canvas.</text>
    <text x="48" y="176" font-size="16">One Light keeps a soft alabaster-lavender backdrop so dark ink</text>
    <text x="48" y="204" font-size="16">stays comfortable without harsh #ffffff glare or Fog teal tint.</text>
    <rect x="48" y="236" width="524" height="118" rx="6" fill="none" stroke="rgb(0%, 0%, 0%)" stroke-width="1.2" opacity="0.45" />
    <text x="68" y="274" font-size="15" font-weight="600">Theorem 4.1 (Quiet Chrome Invariance).</text>
    <text x="68" y="302" font-size="15">Toggling body.ui-faint attenuates dormant/resting chrome while</text>
    <text x="68" y="328" font-size="15">leaving reading ink, prose cards, and focused controls invariant.</text>
    <text x="48" y="402" font-size="18" font-style="italic">E[Y | X = x] = beta_0 + beta_1 x + epsilon</text>
  </g>
</svg>`

test('Chromium E2E: all 8 theme schemes differentiate cleanly and Quiet chrome affects chrome only', async (t) => {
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
  if (shotDir) await mkdir(shotDir, { recursive: true })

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
  const alpha = { id: 'fleet:alpha', name: 'alpha-agent', friendly_name: 'alpha-agent', status: 'thinking', _ts: now - 1000, last_active: new Date(now - 1000).toISOString(), labels: [] }
  const beta = { id: 'fleet:beta', name: 'beta-agent', friendly_name: 'beta-agent', status: 'idle', _ts: now - 5000, last_active: new Date(now - 5000).toISOString(), labels: [] }
  const agents = [actor, alpha, beta]
  const storedPrefs = {
    'readability-profiles': {
      default: { contentOpacity: 1, chromeOpacity: 1, faint: false },
    },
  }

  const actTs1 = new Date(now - 35_000).toISOString()
  const actTs2 = new Date(now - 25_000).toISOString()
  const actTs3 = new Date(now - 15_000).toISOString()

  const toWireActivity = (id, msg) => {
    const rec = buildDaemonActivityRecord(msg, { serverReceivedAtMs: Date.parse(msg.ts), serverBroadcastQueuedAtMs: Date.parse(msg.ts) })
    return {
      id,
      type: 'activity',
      from_id: rec.from,
      fromName: 'alpha-agent',
      fromNameNow: 'alpha-agent',
      recipients: [],
      toNames: [],
      toNamesNow: [],
      text: rec.text,
      metadata: rec.metadata,
      timestamp: rec.timestamp,
    }
  }

  const events = [
    {
      id: 201,
      type: 'chat',
      from_id: 'fleet:alpha',
      fromName: 'alpha-agent',
      fromNameNow: 'alpha-agent',
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: 'Older DM from two hours ago: verify transparent chapter legibility and Warm lilac accents.',
      timestamp: new Date(now - 2 * 3600_000).toISOString(),
      read: true,
      readers: ['fleet:control'],
      readBy: 1,
      recipientCount: 1,
    },
    {
      id: 202,
      type: 'chat',
      from_id: 'fleet:control',
      fromName: 'control',
      fromNameNow: 'control',
      recipients: ['fleet:alpha'],
      toNames: ['alpha-agent'],
      toNamesNow: ['alpha-agent'],
      text: 'Recent DM: check that Quiet chrome never dims messages, subagent briefs, or tool summaries.',
      timestamp: new Date(now - 60_000).toISOString(),
      read: true,
      readers: ['fleet:alpha'],
      readBy: 1,
      recipientCount: 1,
    },
    toWireActivity(203, {
      agent_id: 'fleet:alpha',
      tool: 'Bash',
      input: {
        command: 'npx tsc -p tsconfig.app.json --noEmit && node --test tests/theme-differentiation-and-quiet-chrome.test.mjs',
        description: 'Run strict typecheck and theme contrast tests',
      },
      status: 'done',
      duration: 1420,
      ts: actTs1,
      correlationId: 'call-bash-1',
    }),
    toWireActivity(204, {
      agent_id: 'fleet:alpha',
      tool: 'invoke_subagent',
      input: {
        Role: 'Contrast Auditor',
        TypeName: 'research',
        Prompt: 'Audit Warm Dark and One Light secondary text contrast across activity cards, subagent briefs, and Inbox previews.',
      },
      status: 'done',
      duration: 2100,
      ts: actTs2,
      correlationId: 'call-subagent-1',
    }),
    toWireActivity(205, {
      agent_id: 'fleet:alpha',
      tool: 'schedule',
      input: {
        delaySeconds: 90,
        timerCondition: 'any',
        reason: 'Check QTM Slurm job bi-t8b test output and report findings',
      },
      status: 'done',
      ts: actTs3,
      correlationId: 'call-schedule-1',
    }),
    {
      id: 206,
      type: 'chat',
      from_id: 'fleet:beta',
      fromName: 'beta-agent',
      fromNameNow: 'beta-agent',
      recipients: ['fleet:control'],
      toNames: ['control'],
      toNamesNow: ['control'],
      text: 'Unread preview in Inbox: build artifacts and contrast numbers are ready for review.',
      timestamp: new Date(now - 10_000).toISOString(),
      read: false,
      readers: [],
      readBy: 0,
      recipientCount: 1,
    },
  ]

  await page.routeWebSocket('**/*', (ws) => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-' + project) {
      room.handleSocketConnect({ sessionId: project, socket: { readyState: 1, send: (d) => ws.send(d), close: () => ws.close() } })
      ws.onMessage((d) => room.handleSocketMessage(project, String(d)))
      ws.onClose(() => room.handleSocketClose(project))
    } else if (path === '/ws/fleet') {
      ws.onMessage((raw) => {
        const msg = JSON.parse(raw)
        if (msg.type === 'subscribe-filter' && msg.subId) {
          const f = JSON.stringify(msg.filter || [])
          const matched = f.includes('alpha-agent')
            ? events.filter((e) => e.from_id === 'fleet:alpha' || e.recipients.includes('fleet:alpha'))
            : events.filter((e) => e.type === 'chat' && (e.recipients.includes('fleet:control') || e.from_id === 'fleet:control'))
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
        if (msg.type === 'unread-count') return reply({ agent: msg.agent, count: 1, window_days: msg.window_days ?? 14 })
        if (msg.type === 'prefs-get-all') return reply({ ...storedPrefs })
        if (msg.type === 'prefs-set') {
          storedPrefs[msg.key] = msg.value
          return reply({ ok: true })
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
    if (path === '/example-page-1.svg') return route.fulfill({ contentType: 'image/svg+xml', body: TRANSPARENT_SLIDE_SVG })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents } })
    const asset = resolve(dist, '.' + path)
    if (asset.startsWith(dist + sep) && path.startsWith('/assets/')) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-control')
    localStorage.setItem('fleet-hud-expanded', '1')
    // Fix contentOpacity = 1 and chromeOpacity = 1 so Quiet chrome tests hold readability sliders constant.
    localStorage.setItem('tlda-pref-readability-profiles', JSON.stringify({
      default: { contentOpacity: 1, chromeOpacity: 1, faint: false },
    }))
  })

  page.on('pageerror', (err) => console.log('[pageerror]', String(err && err.message || err).slice(0, 300)))
  await page.goto(origin + '/?project=control&pw=1&name=control', { timeout: 60000 })
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 45000 })
  await page.waitForFunction(() => {
    const shapes = window.__tldraw_editor__.getCurrentPageShapes()
    return shapes.some((s) => s.type === 'fleet-chat') && shapes.some((s) => s.type === 'fleet-inbox')
  }, null, { timeout: 15000 })

  // Position the transparent SVG page cleanly on the left and Chat + Inbox on the right.
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const shapes = editor.getCurrentPageShapes()
    const chats = shapes.filter((s) => s.type === 'fleet-chat')
    const inbox = shapes.find((s) => s.type === 'fleet-inbox')
    const toDelete = shapes
      .filter((s) => s.type === 'fleet-agents' || s.type === 'fleet-search' || s.type === 'fleet-docview' || (s.type === 'fleet-chat' && s.id !== chats[0].id))
      .map((s) => s.id)
    if (toDelete.length) editor.deleteShapes(toDelete)

    // Frame the transparent SVG page cleanly on the left without overlapping Chat.
    editor.setCamera({ x: 36, y: 40, z: 0.56 })

    const hudCam = editor.getViewport('wm:fleet-hud').camera
    const baseX = -hudCam.x + 412 / hudCam.z
    const baseY = -hudCam.y + 36 / hudCam.z
    editor.updateShape({
      id: chats[0].id,
      type: 'fleet-chat',
      x: baseX,
      y: baseY,
      props: { w: 516, h: 680, filter: [[['to', 'alpha-agent']], [['from', 'alpha-agent']]] },
    })
    editor.updateShape({
      id: inbox.id,
      type: 'fleet-inbox',
      x: baseX + 534 / hudCam.z,
      y: baseY,
      props: { w: 300, h: 680 },
    })
  })

  await page.waitForSelector('.fleet-chat-shape .chat-line.from-user .nick-human', { timeout: 15000 })
  await page.waitForSelector('.fleet-chat-shape .chat-activity-card', { timeout: 15000 })
  await page.waitForSelector('.fleet-inbox-shape .fleet-inbox-thread-preview', { timeout: 15000 })

  // Expand the activity card if it starts collapsed so tool summary, subagent brief, and schedule row are visible.
  await page.evaluate(() => {
    const header = document.querySelector('.fleet-chat-shape .chat-activity-card.collapsed .activity-header')
    if (header instanceof HTMLElement) header.click()
  })
  await page.waitForSelector('.fleet-chat-shape .tool-bash-summary', { timeout: 10000 })
  await page.waitForSelector('.fleet-chat-shape .subagent-brief-inline', { timeout: 10000 })
  await page.waitForSelector('.fleet-chat-shape .schedule-reason', { timeout: 10000 })

  const applyTheme = async ({ family, dark, faint = false }) => {
    await page.evaluate(({ family: fam, dark: isDark, faint: isFaint }) => {
      const classes = ['fog-light-mode', 'fog-dark-mode', 'warm-light-mode', 'warm-dark-mode', 'power-light-mode', 'power-dark-mode']
      localStorage.setItem('tlda-theme-family', fam)
      localStorage.setItem('tlda-color-scheme', isDark ? 'dark' : 'light')
      document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light')
      document.body.classList.remove(...classes)
      if (fam) document.body.classList.add(fam + (isDark ? '-dark-mode' : '-light-mode'))
      document.body.classList.toggle('ui-faint', isFaint)
      const editor = window.__tldraw_editor__
      if (editor?.user?.updateUserPreferences) {
        editor.user.updateUserPreferences({ colorScheme: isDark ? 'dark' : 'light' })
      }
    }, { family, dark, faint })
    await page.waitForFunction(
      (expected) => document.documentElement.getAttribute('data-theme') === expected,
      dark ? 'dark' : 'light',
      { timeout: 5000 },
    )
    await page.waitForTimeout(180)
  }

  // 1. Walk all 8 theme schemes, verify differentiation + protected palettes, and capture screenshots.
  const canvasBySlug = new Map()
  for (const scheme of SCHEMES) {
    await applyTheme(scheme)
    const metrics = await page.evaluate(() => {
      const bs = getComputedStyle(document.body)
      const bgEl = document.querySelector('.tl-background')
      const nickHuman = document.querySelector('.fleet-chat-shape .nick-human')
      const fromUserLine = document.querySelector('.fleet-chat-shape .chat-line.from-user')
      const incomingLine = document.querySelector('.fleet-chat-shape .chat-line:not(.from-user):not(.chat-thinking)')
      const unreadTotal = document.querySelector('.fleet-inbox-shape .fleet-inbox-unread-total')
      const activeSort = document.querySelector('.fleet-inbox-shape .fleet-inbox-sort-btn.active')
      const activeTool = document.querySelector('.tlui-layout__bottom .tlui-button[aria-pressed="true"]')
      return {
        canvasBg: bgEl ? getComputedStyle(bgEl).backgroundColor : '',
        accent: bs.getPropertyValue('--accent').trim(),
        pillHover: bs.getPropertyValue('--pill-icon-color-hover').trim(),
        nickHumanColor: nickHuman ? getComputedStyle(nickHuman).color : '',
        fromUserBg: fromUserLine ? getComputedStyle(fromUserLine).backgroundColor : '',
        incomingBg: incomingLine ? getComputedStyle(incomingLine).backgroundColor : '',
        unreadTotalColor: unreadTotal ? getComputedStyle(unreadTotal).color : '',
        unreadTotalBg: unreadTotal ? getComputedStyle(unreadTotal).backgroundColor : '',
        activeSortColor: activeSort ? getComputedStyle(activeSort).color : '',
        activeToolColor: activeTool ? getComputedStyle(activeTool).color : '',
      }
    })
    assert.ok(metrics.canvasBg, `${scheme.slug} has computed canvas background`)
    assert.ok(!canvasBySlug.has(metrics.canvasBg), `${scheme.slug} canvas ${metrics.canvasBg} collides with ${canvasBySlug.get(metrics.canvasBg)}`)
    canvasBySlug.set(metrics.canvasBg, scheme.slug)

    if (scheme.slug === 'one-light') {
      assert.notEqual(metrics.canvasBg, 'rgb(255, 255, 255)', 'One Light canvas must not be pure white')
      assert.notEqual(metrics.canvasBg, 'rgb(210, 223, 227)', 'One Light canvas must not equal Fog Light (#d2dfe3)')
    }
    if (scheme.slug === 'fog-light') {
      assert.equal(metrics.canvasBg, 'rgb(210, 223, 227)', 'Fog Light canvas preserved')
      assert.equal(metrics.nickHumanColor, 'rgb(147, 112, 219)', 'Fog Light human nick preserved')
    }
    if (scheme.slug === 'fog-dark') {
      assert.equal(metrics.canvasBg, 'rgb(26, 32, 36)', 'Fog Dark canvas preserved')
    }
    if (scheme.slug === 'one-dark') {
      assert.equal(metrics.canvasBg, 'rgb(15, 15, 26)', 'One Dark canvas preserved')
      assert.equal(metrics.nickHumanColor, 'rgb(147, 112, 219)', 'One Dark human nick preserved')
    }
    if (scheme.slug === 'warm-light') {
      assert.equal(metrics.nickHumanColor, 'rgb(137, 72, 196)', 'Warm Light human nick carries vivid lilac accent')
      assert.equal(metrics.pillHover, '#8948c4', 'Warm Light pill hover carries vivid lilac accent')
      assert.equal(metrics.unreadTotalColor, 'rgb(137, 72, 196)', 'Warm Light Inbox unread total carries lilac accent')
      assert.equal(metrics.activeSortColor, 'rgb(137, 72, 196)', 'Warm Light active Inbox sort pill carries lilac accent')
      if (metrics.activeToolColor) {
        assert.equal(metrics.activeToolColor, 'rgb(137, 72, 196)', 'Warm Light active toolbar tool carries lilac accent')
      }
    }
    if (scheme.slug === 'warm-dark') {
      assert.equal(metrics.nickHumanColor, 'rgb(204, 150, 250)', 'Warm Dark human nick carries luminous lilac accent')
      assert.equal(metrics.pillHover, '#cc96fa', 'Warm Dark pill hover carries luminous lilac accent')
      assert.equal(metrics.unreadTotalColor, 'rgb(204, 150, 250)', 'Warm Dark Inbox unread total carries luminous lilac accent')
      assert.equal(metrics.activeSortColor, 'rgb(204, 150, 250)', 'Warm Dark active Inbox sort pill carries luminous lilac accent')
      if (metrics.activeToolColor) {
        assert.equal(metrics.activeToolColor, 'rgb(204, 150, 250)', 'Warm Dark active toolbar tool carries luminous lilac accent')
      }
    }

    if (scheme.slug === 'power-light') {
      assert.equal(metrics.canvasBg, 'rgb(255, 255, 255)', 'Power Light canvas is stark white')
      assert.equal(metrics.nickHumanColor, 'rgb(0, 102, 0)', 'Power Light human nick has high-contrast dark green on lime')
      assert.equal(metrics.pillHover, '#ff0099', 'Power Light pill hover carries shocking hot pink')
      assert.equal(metrics.fromUserBg, 'rgba(118, 255, 3, 0.42)', 'Power Light outgoing messages carry high-alpha electric lime')
      assert.equal(metrics.incomingBg, 'rgba(255, 0, 153, 0.24)', 'Power Light incoming messages carry high-alpha shocking pink')
      assert.equal(metrics.unreadTotalBg, 'rgb(212, 0, 120)', 'Power Light Inbox unread badge is solid shocking hot pink')
    }
    if (scheme.slug === 'power-dark') {
      assert.equal(metrics.canvasBg, 'rgb(0, 0, 0)', 'Power Dark canvas preserved')
      assert.equal(metrics.nickHumanColor, 'rgb(0, 255, 0)', 'Power Dark electric lime preserved')
    }

    if (shotDir) {
      await page.screenshot({ path: resolve(shotDir, `theme-${scheme.slug}.png`) })
    }
  }

  // 2. Quiet chrome OFF vs ON with contentOpacity fixed = 1 (Warm Dark + One Light).
  const measureSurface = async () => page.evaluate(() => {
    const snap = (selector) => {
      const el = document.querySelector(selector)
      if (!el) return null
      const s = getComputedStyle(el)
      return { color: s.color, opacity: Number(s.opacity) }
    }
    // Probe resolved --border and --toolbar-bg via temporary hidden probe element.
    const probe = document.createElement('div')
    probe.style.cssText = 'position:fixed;left:-9999px;border:1px solid var(--border);background:var(--toolbar-bg);'
    document.body.appendChild(probe)
    const ps = getComputedStyle(probe)
    const borderResolved = ps.borderTopColor
    const toolbarResolved = ps.backgroundColor
    probe.remove()

    const bs = getComputedStyle(document.body)
    const chatLines = [...document.querySelectorAll('.fleet-chat-shape .chat-line')]
    const oldDm = chatLines.find((el) => el.textContent?.includes('Older DM'))
    const newDm = chatLines.find((el) => el.textContent?.includes('Recent DM'))
    const lineSnap = (el) => {
      if (!el) return null
      const s = getComputedStyle(el)
      const ts = el.querySelector('.chat-ts')
      const body = el.querySelector('.message-body') || el
      const tsStyle = ts ? getComputedStyle(ts) : null
      const bodyStyle = getComputedStyle(body)
      return {
        lineOpacity: Number(s.opacity),
        bodyColor: bodyStyle.color,
        bodyOpacity: Number(bodyStyle.opacity),
        tsColor: tsStyle?.color ?? null,
        tsOpacity: tsStyle ? Number(tsStyle.opacity) : null,
      }
    }

    // Identify one resting chrome control vs one keyboard-focused control.
    const restCtrl = document.querySelector('.fleet-inbox-shape .fleet-inbox-sort-btn:not(.active)')
    const focusedCtrl = document.querySelector('.fleet-inbox-shape .fleet-inbox-mark-all-read')
    const isFocused = Boolean(focusedCtrl && document.activeElement === focusedCtrl)

    return {
      tones: {
        dormant: Number(bs.getPropertyValue('--ui-tone-dormant')),
        rest: Number(bs.getPropertyValue('--ui-tone-rest')),
        border: borderResolved,
        toolbarBg: toolbarResolved,
      },
      content: {
        oldDm: lineSnap(oldDm),
        newDm: lineSnap(newDm),
        nickHuman: snap('.fleet-chat-shape .nick-human'),
        subagentBrief: snap('.fleet-chat-shape .subagent-brief-inline'),
        subagentMeta: snap('.fleet-chat-shape .tool-subagent-meta'),
        bashSummary: snap('.fleet-chat-shape .tool-bash-summary'),
        toolDuration: snap('.fleet-chat-shape .tool-duration'),
        scheduleAt: snap('.fleet-chat-shape .schedule-at'),
        scheduleReason: snap('.fleet-chat-shape .schedule-reason'),
        inboxPreview: snap('.fleet-inbox-shape .fleet-inbox-thread-preview'),
        inboxTime: snap('.fleet-inbox-shape .fleet-inbox-thread-time'),
      },
      chrome: {
        restBtnOpacity: restCtrl ? Number(getComputedStyle(restCtrl).opacity) : null,
        inboxTitleOpacity: snap('.fleet-inbox-shape .fleet-inbox-title')?.opacity ?? null,
      },
      tickers: {
        scheduleTimeText: document.querySelector('.fleet-chat-shape .schedule-time')?.textContent?.trim() ?? null,
        thinkingElapsedVisible: (() => {
          const el = document.querySelector('.fleet-chat-shape .thinking-elapsed')
          if (!el) return false
          return getComputedStyle(el).display !== 'none'
        })(),
      },
      focused: isFocused ? {
        color: getComputedStyle(focusedCtrl).color,
        opacity: Number(getComputedStyle(focusedCtrl).opacity),
      } : null,
    }
  })

  const parseAlpha = (cssColor) => {
    const m = cssColor.match(/rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/)
    if (m) return m[1] !== undefined ? Number(m[1]) : 1
    const m2 = cssColor.match(/color\(srgb\s+[\d.]+\s+[\d.]+\s+[\d.]+\s*(?:\/\s*([\d.]+))?\)/)
    if (m2) return m2[1] !== undefined ? Number(m2[1]) : 1
    return 1
  }

  const focusMarkAllRead = async () => {
    await page.locator('.fleet-inbox-shape .fleet-inbox-mark-all-read').focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await page.waitForFunction(() => {
      const btn = document.querySelector('.fleet-inbox-shape .fleet-inbox-mark-all-read')
      const rest = document.querySelector('.fleet-inbox-shape .fleet-inbox-sort-btn:not(.active)')
      if (!btn || document.activeElement !== btn || !btn.matches(':focus-visible')) return false
      if (btn.getAnimations().length > 0) return false
      if (rest && rest.getAnimations().length > 0) return false
      return true
    }, null, { timeout: 5000 })
  }

  const setQuietChromeViaUi = async (enabled) => {
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: true } }))
    })
    const prefsTabBtn = page.locator('.doc-panel-tab--gear').first()
    await prefsTabBtn.waitFor()
    await prefsTabBtn.click()
    const sectionHeader = page.locator('button[aria-controls="prefs-section-appearance"]').first()
    await sectionHeader.waitFor()
    if ((await sectionHeader.getAttribute('aria-expanded')) !== 'true') {
      await sectionHeader.click()
    }
    const checkbox = page.locator('#prefs-section-appearance label.prefs-check', { hasText: 'Quiet chrome' }).locator('input[type="checkbox"]')
    await checkbox.waitFor()
    if ((await checkbox.isChecked()) !== enabled) {
      await checkbox.click()
    }
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: false } }))
    })
    await page.waitForFunction(
      (want) => document.body.classList.contains('ui-faint') === want,
      enabled,
      { timeout: 5000 },
    )
    await page.waitForTimeout(150)
  }

  for (const target of [
    { label: 'warm-dark', family: 'warm', dark: true },
    { label: 'one-light', family: '', dark: false },
  ]) {
    await applyTheme({ family: target.family, dark: target.dark, faint: false })
    await setQuietChromeViaUi(false)
    await focusMarkAllRead()
    const off = await measureSurface()
    if (shotDir) await page.screenshot({ path: resolve(shotDir, `quiet-chrome-${target.label}-off.png`) })

    await setQuietChromeViaUi(true)
    await focusMarkAllRead()
    const on = await measureSurface()
    if (shotDir) await page.screenshot({ path: resolve(shotDir, `quiet-chrome-${target.label}-on.png`) })

    // Every reading/content surface must remain 100% invariant when Quiet chrome toggles.
    assert.ok(off.content.oldDm && off.content.newDm, `${target.label}: old and new DMs present`)
    assert.ok(off.content.subagentBrief && off.content.bashSummary && off.content.scheduleReason, `${target.label}: activity card content present`)
    assert.deepEqual(on.content, off.content, `${target.label}: Quiet chrome must not alter any reading/content surface`)

    // Focused control must remain invariant at full opacity.
    assert.ok(off.focused && on.focused, `${target.label}: focused control measured`)
    assert.deepEqual(on.focused, off.focused, `${target.label}: focused control must remain invariant under Quiet chrome`)

    // Static borders stay untouched under Quiet chrome (borders aren't moving).
    assert.equal(on.tones.border, off.tones.border, `${target.label}: static --border stays invariant under Quiet chrome`)

    // Live tickers silence cleanly under Quiet chrome and stop mutating over time.
    assert.match(off.tickers.scheduleTimeText || '', /^in \d+/, `${target.label}: timer ticks live when Quiet chrome is OFF`)
    assert.equal(on.tickers.scheduleTimeText, 'scheduled', `${target.label}: timer shows calm static 'scheduled' when Quiet chrome is ON`)
    assert.equal(on.tickers.thinkingElapsedVisible, false, `${target.label}: thinking elapsed counter hidden under Quiet chrome`)
    if (target.label === 'warm-dark') {
      await page.waitForTimeout(1400)
      const afterWait = await page.evaluate(() => document.querySelector('.fleet-chat-shape .schedule-time')?.textContent?.trim() ?? null)
      assert.equal(afterWait, 'scheduled', 'timer text stays completely still under Quiet chrome across 1Hz tick boundary')
    }

    // Resting ambient chrome controls & toolbars still soften quietly.
    assert.ok(on.tones.dormant < off.tones.dormant, `${target.label}: --ui-tone-dormant drops`)
    assert.ok(on.tones.rest < off.tones.rest, `${target.label}: --ui-tone-rest drops`)
    assert.ok(on.chrome.inboxTitleOpacity < off.chrome.inboxTitleOpacity, `${target.label}: inbox title quiets`)
    if (off.chrome.restBtnOpacity !== null && on.chrome.restBtnOpacity !== null) {
      assert.ok(on.chrome.restBtnOpacity < off.chrome.restBtnOpacity, `${target.label}: resting chrome button quiets`)
    }
    assert.ok(parseAlpha(on.tones.toolbarBg) < parseAlpha(off.tones.toolbarBg), `${target.label}: --toolbar-bg alpha softens`)
  }
})
