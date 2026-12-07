// Real-Chromium Playwright browser test for SPA Tailscale connection recovery,
// offline-bootable recovery shell Service Worker, in-place recovery without
// editor remount, 5xx vs 401/403 distinction, and non-tailnet public file-mode isolation.
//
// Run against a production build (`dist/`):
//   node --test tests/tailscale-recovery.browser.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import test from 'node:test'
import { TLSocketRoom } from '@tldraw/sync-core'
import { chromium } from 'playwright'
import { WebSocketServer } from 'ws'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const TAILNET_HOST = 'tlda.example-tailnet.ts.net'
const PROJECT = 'tailnet-paper'
const PUBLIC_PROJECT = 'public-paper'
const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')

function svgPage(number, label) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 612 792" width="612" height="792">
  <rect width="612" height="792" fill="#ffffff"/>
  <text x="72" y="120" font-size="24" font-family="sans-serif" fill="#111111">${label} — Page ${number}</text>
  <text x="72" y="170" font-size="14" font-family="sans-serif" fill="#333333">Real-Chromium Tailscale recovery verification document.</text>
</svg>`
}

const MIME = {
  '.mjs': 'application/javascript',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
}

async function startFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-tailscale-recovery-'))
  const pages = [
    { file: 'paper-page-1.svg', width: 612, height: 792 },
    { file: 'paper-page-2.svg', width: 612, height: 792 },
  ]
  const manifest = {
    source: { format: 'latex', renderer: 'latex', root: 'paper.tex' },
    document: { format: 'pdf' },
    view: { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: true } },
    pages,
  }
  const projectRecord = {
    name: PROJECT,
    pages: pages.length,
    format: 'svg',
    buildStatus: 'success',
    mainFile: 'paper.tex',
    targets: [{ texBase: 'paper', pages: pages.length }],
  }
  const publicProjectRecord = {
    name: PUBLIC_PROJECT,
    pages: pages.length,
    format: 'svg',
    buildStatus: 'success',
    mainFile: 'paper.tex',
    targets: [{ texBase: 'paper', pages: pages.length }],
  }

  // Modes: 'ok' | 'offline' | '503' | '401'
  let tailnetMode = 'ok'
  let healthProbeCount = 0
  let healthProbeBypassSeen = false

  const rooms = new Map()
  const activeWsClients = new Set()

  // Generate an ephemeral self-signed TLS cert for `tlda.example-tailnet.ts.net`
  // so Chromium runs the real Service Worker on an authentic HTTPS `.ts.net` origin.
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', `/CN=${TAILNET_HOST}`,
    '-addext', `subjectAltName=DNS:${TAILNET_HOST},IP:127.0.0.1`,
  ], { stdio: 'ignore' })
  const tlsCreds = { key: await readFile(keyPath), cert: await readFile(certPath) }

  const handleRequest = (scheme) => async (req, res) => {
    const hostHeader = req.headers.host || '127.0.0.1'
    const isTailnetReq = hostHeader.toLowerCase().startsWith(TAILNET_HOST)
    const origin = `${scheme}://${hostHeader}`
    const wsOrigin = `${scheme === 'https' ? 'wss' : 'ws'}://${hostHeader}`
    const parsedUrl = new URL(req.url || '/', origin)
    const path = parsedUrl.pathname

    // Simulate VPN-off / tailnet unreachable by destroying the socket immediately.
    if (isTailnetReq && tailnetMode === 'offline') {
      req.socket.destroy()
      return
    }

    const sendJson = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }

    try {
      if (path === '/api/health') {
        if (isTailnetReq) {
          healthProbeCount++
          if (parsedUrl.searchParams.get('_tlda_sw_bypass') === '1') healthProbeBypassSeen = true
          if (tailnetMode === '503') return sendJson(503, { ok: false, error: 'backend restarting' })
          if (tailnetMode === '401') return sendJson(401, { ok: false, error: 'unauthorized' })
          return sendJson(200, { ok: true, fleet: 'embedded' })
        }
        // Public reader fixture: even if backend API is 503, file-mode reader stays unaffected.
        return sendJson(503, { ok: false, error: 'unavailable' })
      }

      if (path === '/api/auth/me') {
        if (isTailnetReq && tailnetMode === '401') return sendJson(401, { error: 'unauthorized' })
        if (isTailnetReq && tailnetMode === '503') return sendJson(503, { error: 'server error' })
        return sendJson(200, { presenter: true, dev: true, publisher: true })
      }

      if (path === '/api/build-info') {
        return sendJson(200, { ok: true, gitSha: 'test-sha' })
      }

      if (path === '/') {
        const endpoint = { http: origin, ws: wsOrigin }
        const config = isTailnetReq
          ? { name: 'tailnet-test', database: endpoint, store: endpoint, pages: 'store', basePath: '/', licenseKey: '' }
          : { name: 'public-files-test', database: endpoint, store: endpoint, pages: 'files', basePath: '/', licenseKey: '' }
        const rawHtml = await readFile(join(dist, 'index.html'), 'utf8')
        const html = rawHtml.replace(
          /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
          `window.__TLDA_CONFIG__=${JSON.stringify(config)}</script>`,
        )
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
        res.end(html)
        return
      }

      // Public file-mode reader static files at root
      if (!isTailnetReq) {
        if (path === '/manifest.json') return sendJson(200, { documents: { [PUBLIC_PROJECT]: publicProjectRecord } })
        if (path === '/document-manifest.json' || path === '/page-info.json') return sendJson(200, manifest)
        if (path === '/paper-page-1.svg' || path === '/paper-page-2.svg') {
          const num = path.includes('page-1') ? 1 : 2
          res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
          res.end(svgPage(num, 'Public Reader'))
          return
        }
      }

      if (isTailnetReq) {
        if (tailnetMode === '503' && (path.startsWith('/api/') || path.startsWith('/docs/'))) {
          return sendJson(503, { error: 'server error' })
        }
        if (tailnetMode === '401' && (path.startsWith('/api/') || path.startsWith('/docs/'))) {
          return sendJson(401, { error: 'Authentication required' })
        }
        if (path === '/docs/manifest.json') return sendJson(200, { documents: { [PROJECT]: projectRecord } })
        if (path === '/api/projects') return sendJson(200, { projects: [projectRecord] })
        if (path === '/api/projects/archived') return sendJson(200, { projects: [] })
        if (path === '/api/projects/book-collections') return sendJson(200, { collections: [], errors: [] })
        if (path === `/api/projects/${PROJECT}`) return sendJson(200, projectRecord)
        if (path === `/docs/${PROJECT}/document-manifest.json` || path === `/docs/${PROJECT}/page-info.json`) {
          return sendJson(200, manifest)
        }
        if (path === `/docs/${PROJECT}/paper-page-1.svg` || path === `/docs/${PROJECT}/paper-page-2.svg`) {
          const num = path.includes('page-1') ? 1 : 2
          res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
          res.end(svgPage(num, 'Tailnet Document'))
          return
        }
      }

      // Serve built dist/ assets (including sw.js with Cache-Control: no-cache)
      const file = resolve(dist, '.' + path)
      if (!file.startsWith(dist + sep) || !MIME[extname(file)]) {
        res.writeHead(404).end()
        return
      }
      const buf = await readFile(file)
      const headers = { 'Content-Type': MIME[extname(file)] }
      if (path === '/sw.js') headers['Cache-Control'] = 'no-cache'
      res.writeHead(200, headers)
      res.end(buf)
    } catch {
      if (!res.headersSent) res.writeHead(404).end()
    }
  }

  const tailnetServer = createHttpsServer(tlsCreds, handleRequest('https'))
  const publicServer = createHttpServer(handleRequest('http'))

  const attachWss = (srv) => {
    const wss = new WebSocketServer({ server: srv })
    wss.on('connection', (ws, req) => {
      const hostHeader = req.headers.host || '127.0.0.1'
      const isTailnetReq = hostHeader.toLowerCase().startsWith(TAILNET_HOST)
      const path = new URL(req.url || '/', `http://${hostHeader}`).pathname

      if (isTailnetReq && tailnetMode !== 'ok') {
        ws.terminate()
        return
      }
      activeWsClients.add(ws)
      ws.on('close', () => activeWsClients.delete(ws))

      if (path.startsWith('/sync/doc-')) {
        if (!rooms.has(path)) rooms.set(path, new TLSocketRoom({ schema: syncSchema }))
        const room = rooms.get(path)
        room.handleSocketConnect({ sessionId: crypto.randomUUID(), socket: ws })
      } else if (path === '/ws/fleet') {
        ws.on('message', bytes => {
          const msg = JSON.parse(String(bytes))
          const actor = { id: 'fleet:tester', name: 'tester', human: true }
          const replies = {
            login: actor,
            register: { agent: actor },
            'agents-page': { agents: [actor], totals: { awake: 1, hibernating: 0, total: 1 } },
            'tasks-page': { tasks: [] },
            items: { items: [] },
            'prefs-get': { prefs: {} },
            heartbeat: { ok: true },
          }
          if (msg.id) ws.send(JSON.stringify({ id: msg.id, result: replies[msg.type] || {} }))
        })
      } else {
        ws.close()
      }
    })
    return wss
  }

  const tailnetWss = attachWss(tailnetServer)
  const publicWss = attachWss(publicServer)

  await new Promise(resolveListen => tailnetServer.listen(0, '127.0.0.1', resolveListen))
  await new Promise(resolveListen => publicServer.listen(0, '127.0.0.1', resolveListen))
  const tailnetOrigin = `https://${TAILNET_HOST}:${tailnetServer.address().port}`
  const publicOrigin = `http://127.0.0.1:${publicServer.address().port}`

  const context = await chromium.launchPersistentContext(join(dir, 'profile'), {
    executablePath: process.env.CHROMIUM_PATH,
    headless: true,
    ignoreHTTPSErrors: true,
    viewport: { width: 1100, height: 800 },
    args: [
      `--host-resolver-rules=MAP ${TAILNET_HOST} 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`,
      '--ignore-certificate-errors',
    ],
  })
  // Block external CDN traffic (only allow our local test origins)
  await context.route('https://**/*', route => {
    if (route.request().url().startsWith(tailnetOrigin)) return route.continue()
    return route.abort()
  })

  t.after(async () => {
    await context.close()
    for (const ws of activeWsClients) ws.terminate()
    for (const room of rooms.values()) room.close()
    tailnetWss.close()
    publicWss.close()
    await new Promise(resolveClose => tailnetServer.close(resolveClose))
    await new Promise(resolveClose => publicServer.close(resolveClose))
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })

  function setTailnetMode(nextMode) {
    tailnetMode = nextMode
    if (nextMode !== 'ok') {
      for (const ws of [...activeWsClients]) {
        try { ws.terminate() } catch { /* socket may already be closed while simulating drop */ }
      }
    }
  }

  return {
    context,
    tailnetOrigin,
    publicOrigin,
    setTailnetMode,
    getHealthStats: () => ({ healthProbeCount, healthProbeBypassSeen }),
  }
}

test('Tailscale SPA recovery: offline SW startup, open-doc non-shifting banner + in-place recovery, 5xx vs 401, and public reader isolation', async (t) => {
  const fx = await startFixture(t)
  const page = fx.context.pages()[0] || await fx.context.newPage()
  page.setDefaultTimeout(15_000)

  // --- 1. Initial online visit: install offline shell SW, load document, move camera, write unsent draft ---
  await page.goto(`${fx.tailnetOrigin}/?project=${PROJECT}&name=tester`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => (
    Boolean(window.__tldaCameraRestoredAt)
    && window.__tldraw_editor__?.getCurrentPageShapes().filter(s => s.type === 'svg-page').length === 2
  ))

  // Wait for the real offline shell Service Worker to activate and control the page
  await page.waitForFunction(async () => {
    const reg = await navigator.serviceWorker?.ready
    return Boolean(reg?.active?.state === 'activated')
  })

  // Move reading position (camera) and persist an unsent composer draft, then flush on visibility hide
  const savedCamera = await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    editor.setCamera({ x: -85, y: -520, z: 1.15 })
    localStorage.setItem('tlda-chat-drafts', JSON.stringify({
      'chat:tailscale-test': { text: 'Unsent draft survives VPN-off restart', ts: Date.now() },
    }))
    window.dispatchEvent(new Event('pagehide'))
    const c = editor.getCamera()
    return { x: c.x, y: c.y, z: c.z }
  })
  assert.ok(Math.abs(savedCamera.y - (-520)) < 5, 'camera moved to reading position')

  // Re-navigate once while online so SW controls the client and caches the shell with window.__TLDA_CONFIG__
  await page.goto(`${fx.tailnetOrigin}/?project=${PROJECT}&name=tester`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller) && Boolean(window.__tldraw_editor__))

  // --- 2. VPN-off startup: kill tailnet backend -> navigate -> offline SW boots recovery panel -> backend returns -> recover same doc/position/draft ---
  fx.setTailnetMode('offline')
  await page.goto(`${fx.tailnetOrigin}/?project=${PROJECT}&name=tester`, { waitUntil: 'domcontentloaded' })

  const startupPanel = page.getByTestId('tailscale-startup-recovery')
  await startupPanel.waitFor({ state: 'visible' })
  assert.equal(await startupPanel.getAttribute('data-status'), 'unreachable')
  assert.match(await startupPanel.textContent(), /Can't reach your server/)
  assert.ok(await page.getByTestId('open-tailscale-action').isVisible())
  assert.ok(await page.getByTestId('recovery-retry-btn').isVisible())

  // Collapsed "Make this automatic on this device" expands and shows platform override + exact .ts.net host
  const autoToggle = page.getByTestId('make-automatic-toggle')
  assert.equal(await autoToggle.getAttribute('aria-expanded'), 'false')
  await autoToggle.click()
  assert.equal(await autoToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await page.getByTestId('tailscale-host-value').textContent(), TAILNET_HOST)

  // Override platform to Android -> verify direct tailscale://navigate link
  await page.locator('[data-platform="android"]').click()
  assert.equal(await page.getByTestId('open-tailscale-action').getAttribute('href'), 'tailscale://navigate')

  // Override platform to iPhone / iPad -> verify simplified VPN On Demand + Detect MagicDNS hostnames instructions
  await page.locator('[data-platform="ios"]').click()
  const setupText = await page.getByTestId('tailscale-setup-guide').textContent()
  assert.match(setupText, /VPN On Demand/)
  assert.match(setupText, /Detect MagicDNS hostnames/)
  assert.match(setupText, /Do Nothing/)
  assert.equal(await page.getByTestId('tailscale-shortcut-link').count(), 0)

  // On a short viewport, the startup recovery panel must scroll cleanly to its bottom
  const prevViewport = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 340 })
  const startupScroll = await page.evaluate(() => {
    const screen = document.querySelector('.ts-recovery-screen')
    screen.scrollTop = screen.scrollHeight
    const bottomLink = screen.querySelector('.ts-doc-links')
    const bottomRect = bottomLink?.getBoundingClientRect()
    return {
      overflowY: getComputedStyle(screen).overflowY,
      scrollHeight: screen.scrollHeight,
      clientHeight: screen.clientHeight,
      scrollTop: screen.scrollTop,
      bottomVisible: Boolean(bottomRect && bottomRect.bottom <= window.innerHeight + 2),
    }
  })
  assert.equal(startupScroll.overflowY, 'auto')
  assert.ok(startupScroll.scrollHeight > startupScroll.clientHeight, 'expanded startup card overflows short viewport')
  assert.ok(startupScroll.scrollTop > 0, 'startup recovery screen must scroll when taller than viewport')
  assert.equal(startupScroll.bottomVisible, true, 'bottom of startup setup guide must be reachable by scrolling')
  if (prevViewport) await page.setViewportSize(prevViewport)

  // Backend returns -> trigger Retry (or automatic backoff recovery) -> recovers SAME document, saved reading position, and unsent draft!
  fx.setTailnetMode('ok')
  if (await page.getByTestId('recovery-retry-btn').isVisible()) {
    await page.getByTestId('recovery-retry-btn').click({ timeout: 2_000 }).catch(() => {})
  }
  await startupPanel.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => (
    Boolean(window.__tldaCameraRestoredAt)
    && window.__tldraw_editor__?.getCurrentPageShapes().filter(s => s.type === 'svg-page').length === 2
  ))
  const restored = await page.evaluate(() => {
    const c = window.__tldraw_editor__.getCamera()
    const drafts = JSON.parse(localStorage.getItem('tlda-chat-drafts') || '{}')
    return {
      camera: { x: c.x, y: c.y, z: c.z },
      draft: drafts['chat:tailscale-test']?.text || null,
    }
  })
  assert.ok(Math.abs(restored.camera.y - (-520)) < 10, `expected camera y near -520, got ${restored.camera.y}`)
  assert.equal(restored.draft, 'Unsent draft survives VPN-off restart')

  // --- 3. Open document -> backend drops -> small non-shifting banner keeps document & editor mounted -> in-place recovery without remount ---
  const beforeDrop = await page.evaluate(() => {
    window.__tldaEditorIdentityCheck = window.__tldraw_editor__
    const rect = document.querySelector('.tl-container')?.getBoundingClientRect()
    return { top: rect?.top ?? null, left: rect?.left ?? null, width: rect?.width ?? null, height: rect?.height ?? null }
  })
  assert.notEqual(beforeDrop.top, null)

  fx.setTailnetMode('offline')
  const banner = page.getByTestId('tailscale-connection-banner')
  await banner.waitFor({ state: 'visible' })
  assert.equal(await banner.getAttribute('data-status'), 'unreachable')
  assert.match(await banner.textContent(), /Can't reach your server/)

  // UI stillness & mounted editor check while disconnected
  const duringDrop = await page.evaluate(() => {
    const rect = document.querySelector('.tl-container')?.getBoundingClientRect()
    return {
      sameEditor: window.__tldraw_editor__ === window.__tldaEditorIdentityCheck,
      top: rect?.top ?? null,
      left: rect?.left ?? null,
      width: rect?.width ?? null,
      height: rect?.height ?? null,
    }
  })
  assert.equal(duringDrop.sameEditor, true, 'editor MUST remain mounted while disconnected')
  assert.deepEqual(
    { top: duringDrop.top, left: duringDrop.left, width: duringDrop.width, height: duringDrop.height },
    beforeDrop,
    'non-shifting banner must cause 0px layout shift on the open document',
  )

  // Expand "Make this automatic on this device" inside the fixed banner on a short viewport
  // and verify the banner stays within viewport height and its drawer scrolls to the bottom.
  const prevBannerViewport = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 340 })
  await page.getByTestId('banner-make-automatic-toggle').click()
  const bannerScroll = await page.evaluate(() => {
    const box = document.querySelector('.ts-banner')
    const drawer = document.querySelector('.ts-banner-drawer')
    drawer.scrollTop = drawer.scrollHeight
    const boxRect = box.getBoundingClientRect()
    const bottomLink = drawer.querySelector('.ts-doc-links')
    const bottomRect = bottomLink?.getBoundingClientRect()
    return {
      bannerBottom: boxRect.bottom,
      viewportHeight: window.innerHeight,
      scrollHeight: drawer.scrollHeight,
      clientHeight: drawer.clientHeight,
      scrollTop: drawer.scrollTop,
      bottomVisible: Boolean(bottomRect && bottomRect.bottom <= boxRect.bottom + 2),
    }
  })
  assert.ok(bannerScroll.bannerBottom <= bannerScroll.viewportHeight + 2, 'banner must stay within viewport height')
  assert.ok(bannerScroll.scrollHeight > bannerScroll.clientHeight, 'expanded banner drawer overflows short viewport')
  assert.ok(bannerScroll.scrollTop > 0, 'banner drawer must scroll to reveal bottom instructions')
  assert.equal(bannerScroll.bottomVisible, true, 'bottom of banner setup drawer must be reachable by scrolling')
  await page.getByTestId('banner-make-automatic-toggle').click()
  if (prevBannerViewport) await page.setViewportSize(prevBannerViewport)

  // Backend returns -> Retry (or auto-recovery) -> banner disappears AND same editor instance survived in place!
  fx.setTailnetMode('ok')
  if (await page.getByTestId('banner-retry-btn').isVisible()) {
    await page.getByTestId('banner-retry-btn').click({ timeout: 2_000 }).catch(() => {})
  }
  await banner.waitFor({ state: 'hidden' })
  const sameAfterRecovery = await page.evaluate(() => window.__tldraw_editor__ === window.__tldaEditorIdentityCheck)
  assert.equal(sameAfterRecovery, true, 'in-place recovery must not remount the editor')

  // --- 4. Server 5xx vs 401/403 distinct states (backend reached, never blames Tailscale) ---
  fx.setTailnetMode('503')
  await banner.waitFor({ state: 'visible' })
  assert.equal(await banner.getAttribute('data-status'), 'server-error')
  assert.match(await banner.textContent(), /Server error/)
  assert.match(await banner.textContent(), /HTTP 503/)
  assert.equal(await banner.getByTestId('open-tailscale-action').count(), 0, '5xx must not show Open Tailscale')

  fx.setTailnetMode('401')
  await page.getByTestId('banner-retry-btn').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="tailscale-connection-banner"]')?.getAttribute('data-status') === 'auth-required')
  assert.match(await banner.textContent(), /Sign-in or access required/)
  assert.match(await banner.textContent(), /HTTP 401/)
  assert.equal(await banner.getByTestId('open-tailscale-action').count(), 0, '401/403 must not show Open Tailscale')

  // Confirm health probes actually hit /api/health with SW bypass query param
  const stats = fx.getHealthStats()
  assert.ok(stats.healthProbeCount >= 2, 'health probe hit /api/health')
  assert.equal(stats.healthProbeBypassSeen, true, 'health probe carried _tlda_sw_bypass=1')

  // Recover back to ok cleanly
  fx.setTailnetMode('ok')
  if (await page.getByTestId('banner-retry-btn').isVisible()) {
    await page.getByTestId('banner-retry-btn').click({ timeout: 2_000 }).catch(() => {})
  }
  await banner.waitFor({ state: 'hidden' })

  // --- 5. Non-tailnet public file-mode reader is completely unaffected ---
  const publicPage = await fx.context.newPage()
  publicPage.setDefaultTimeout(15_000)
  await publicPage.goto(`${fx.publicOrigin}/?project=${PUBLIC_PROJECT}`, { waitUntil: 'domcontentloaded' })
  await publicPage.waitForFunction(() => (
    window.__tldraw_editor__?.getCurrentPageShapes().filter(s => s.type === 'svg-page').length === 2
  ))
  assert.equal(await publicPage.getByTestId('tailscale-startup-recovery').count(), 0)
  assert.equal(await publicPage.getByTestId('tailscale-connection-banner').count(), 0)
  const publicSwReg = await publicPage.evaluate(async () => {
    const reg = await navigator.serviceWorker?.getRegistration()
    return reg ? reg.scope : null
  })
  assert.equal(publicSwReg, null, 'public file-mode reader must not register the Tailscale SW')
  await publicPage.close()
})
