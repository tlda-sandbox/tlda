import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  ANDROID_CHROME_INTENT_URL,
  ANDROID_TAILSCALE_URL,
  APPLE_SHORTCUT_NAME,
  TAILSCALE_PLATFORM_STORAGE_KEY,
  buildAppleShortcutUrl,
  detectTailscalePlatform,
  extractTailnetHost,
  getTailscalePlatformOverride,
  isAndroidChrome,
  isTailnetHost,
  resolveEffectivePlatform,
  resolveTailnetBackend,
  setTailscalePlatformOverride,
  subscribeTailscalePlatformOverride,
} from '../src/tailscale/platform'
import {
  DEFAULT_BACKOFF_SCHEDULE_MS,
  SW_BYPASS_QUERY_PARAM,
  buildHealthProbeUrl,
  classifyHealthProbeError,
  classifyHealthProbeResponse,
  createConnectionRecoveryController,
  probeBackendHealth,
} from '../src/tailscale/connectionRecovery'
import {
  RECOVERY_SNAPSHOT_STORAGE_KEY,
  createRecoverySnapshotStore,
  isOperationIdempotentForReplay,
  shouldAutoReplayWrite,
} from '../src/tailscale/sessionSnapshot'
import {
  SW_BYPASS_HEADER,
  classifySwRequest,
  computeSwUrl,
  isPrecacheAssetPath,
  isSwBypassedUrl,
  shouldCacheNavigationResponse,
} from '../src/tailscale/swPolicy.mjs'
import { buildSwSource, selectPrecacheAssets } from '../src/tailscale/buildSwSource.mjs'
import { appAssetCacheControl } from '../server/lib/app-assets.mjs'
import { spaFallbackRefusal } from '../shared/spa-fallback-refusal.mjs'

registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return next(url, context)
  },
})

function makeMemoryStorage() {
  const data = new Map<string, string>()
  return {
    data,
    getItem(key: string) { return data.has(key) ? data.get(key)! : null },
    setItem(key: string, value: string) { data.set(key, String(value)) },
    removeItem(key: string) { data.delete(key) },
  }
}

function makeFakeTimers(startMs = 1_700_000_000_000) {
  let nowMs = startMs
  let nextId = 1
  const queue = new Map<number, { at: number; fn: () => void }>()
  return {
    get activeCount() { return queue.size },
    now: () => nowMs,
    setTimeout: ((fn: (...args: any[]) => void, delay = 0) => {
      const id = nextId++
      queue.set(id, { at: nowMs + Math.max(0, Number(delay) || 0), fn: () => fn() })
      return id as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout,
    clearTimeout: ((id: ReturnType<typeof setTimeout>) => {
      queue.delete(id as unknown as number)
    }) as typeof clearTimeout,
    async advance(ms: number) {
      const target = nowMs + ms
      while (true) {
        let soonestId: number | null = null
        let soonestAt = Infinity
        for (const [id, entry] of queue) {
          if (entry.at <= target && entry.at < soonestAt) {
            soonestAt = entry.at
            soonestId = id
          }
        }
        if (soonestId === null) break
        const entry = queue.get(soonestId)!
        queue.delete(soonestId)
        nowMs = entry.at
        entry.fn()
        await Promise.resolve()
        await Promise.resolve()
      }
      nowMs = target
    },
  }
}

test('health probe state classification distinguishes unreachable, 401/403, 5xx, and 200', async () => {
  assert.equal(classifyHealthProbeResponse(200).status, 'connected')
  assert.equal(classifyHealthProbeResponse(204).status, 'connected')

  const unauth = classifyHealthProbeResponse(401)
  assert.equal(unauth.status, 'auth-required')
  assert.equal(unauth.httpStatus, 401)

  const forbidden = classifyHealthProbeResponse(403)
  assert.equal(forbidden.status, 'auth-required')
  assert.equal(forbidden.httpStatus, 403)

  for (const code of [500, 502, 503, 504]) {
    const err = classifyHealthProbeResponse(code)
    assert.equal(err.status, 'server-error')
    assert.equal(err.httpStatus, code)
  }

  const netErr = classifyHealthProbeError(new TypeError('Failed to fetch'))
  assert.equal(netErr.status, 'unreachable')
  assert.equal(netErr.httpStatus, null)
  assert.equal(netErr.reason, 'network-error')

  const abortErr = new Error('The operation was aborted')
  abortErr.name = 'AbortError'
  const timeoutOutcome = classifyHealthProbeError(abortErr)
  assert.equal(timeoutOutcome.status, 'unreachable')
  assert.equal(timeoutOutcome.reason, 'timeout')

  // Verify buildHealthProbeUrl + probeBackendHealth uses no-store, SW bypass, and timeout
  const probeUrl = buildHealthProbeUrl('https://tlda.example-tailnet.ts.net')
  const parsed = new URL(probeUrl)
  assert.equal(parsed.pathname, '/api/health')
  assert.equal(parsed.searchParams.get(SW_BYPASS_QUERY_PARAM), '1')

  let capturedInit: RequestInit | undefined
  let capturedUrl = ''
  const timers = makeFakeTimers()
  const okOutcome = await probeBackendHealth('https://tlda.example-tailnet.ts.net', {
    timers,
    fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input)
      capturedInit = init
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch,
  })
  assert.equal(okOutcome.status, 'connected')
  assert.equal(capturedUrl, probeUrl)
  assert.equal(capturedInit?.cache, 'no-store')
  assert.equal(capturedInit?.method, 'GET')
  assert.ok(capturedInit?.signal instanceof AbortSignal)

  // Timeout counterfactual: hung fetch aborts at timeoutMs and classifies as unreachable/timeout
  const hungPromise = probeBackendHealth('https://tlda.example-tailnet.ts.net', {
    timers,
    timeoutMs: 1500,
    fetcher: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted')
        err.name = 'AbortError'
        reject(err)
      })
    })) as typeof fetch,
  })
  await timers.advance(1500)
  const timedOut = await hungPromise
  assert.equal(timedOut.status, 'unreachable')
  assert.equal(timedOut.reason, 'timeout')
})

test('visibilitychange/pageshow coalesces retries, uses bounded backoff while visible, and runs zero timers while hidden', async () => {
  const timers = makeFakeTimers()
  let visible = true
  let mode: 'fail' | 'ok' | 'auth' | '503' = 'fail'
  const probeTimes: number[] = []
  let recoveredCount = 0

  const controller = createConnectionRecoveryController({
    config: {
      pages: 'store',
      database: { http: 'https://tlda.example-tailnet.ts.net' },
      store: { http: 'https://tlda.example-tailnet.ts.net' },
    },
    timers,
    backoffScheduleMs: [2_000, 4_000, 8_000],
    wakeupCoalesceMs: 300,
    isVisible: () => visible,
    fetcher: (async () => {
      probeTimes.push(timers.now())
      if (mode === 'fail') throw new TypeError('Failed to fetch')
      if (mode === 'auth') return new Response('', { status: 401 })
      if (mode === '503') return new Response('', { status: 503 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch,
  })
  controller.onRecovered(() => { recoveredCount++ })

  // First probe fails -> status unreachable, schedules 2s backoff
  await controller.probeNow('startup')
  assert.equal(controller.getSnapshot().status, 'unreachable')
  assert.equal(probeTimes.length, 1)
  assert.equal(timers.activeCount, 1)

  // Bounded backoff: +2000ms -> attempt 2, +4000ms -> attempt 3, +8000ms -> attempt 4, +8000ms (capped) -> attempt 5
  await timers.advance(2_000)
  assert.equal(probeTimes.length, 2)
  await timers.advance(4_000)
  assert.equal(probeTimes.length, 3)
  await timers.advance(8_000)
  assert.equal(probeTimes.length, 4)
  await timers.advance(8_000)
  assert.equal(probeTimes.length, 5)
  assert.equal(DEFAULT_BACKOFF_SCHEDULE_MS.at(-1), 30_000)

  // Hide page -> zero timers running while hidden!
  visible = false
  controller.handleVisibilityChange('hidden')
  assert.equal(timers.activeCount, 0, 'no timers may remain scheduled while hidden')
  await timers.advance(120_000)
  assert.equal(probeTimes.length, 5, 'zero probes fired during 2 minutes hidden')

  // Return to foreground: visibilitychange + pageshow firing together MUST coalesce into ONE probe
  visible = true
  mode = 'fail'
  controller.handleVisibilityChange('visible')
  controller.handlePageShow(true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(probeTimes.length, 6, 'visibilitychange + pageshow coalesced into a single probe')

  // Auth 401/403 must NOT schedule automatic backoff timers
  mode = 'auth'
  await controller.retryNow()
  assert.equal(controller.getSnapshot().status, 'auth-required')
  assert.equal(controller.getSnapshot().httpStatus, 401)
  assert.equal(timers.activeCount, 0, 'auth-required must not auto-poll on a timer')

  // 5xx enters server-error and schedules bounded backoff
  mode = '503'
  await controller.retryNow()
  assert.equal(controller.getSnapshot().status, 'server-error')
  assert.equal(controller.getSnapshot().httpStatus, 503)
  assert.equal(timers.activeCount, 1)

  // Backend returns -> transitions to connected, clears timers, fires onRecovered
  mode = 'ok'
  await timers.advance(2_000)
  assert.equal(controller.getSnapshot().status, 'connected')
  assert.equal(controller.getSnapshot().recoveryCount, 1)
  assert.equal(recoveredCount, 1)
  assert.equal(timers.activeCount, 0)

  controller.dispose()
})

test('platform detection, override persistence, .ts.net extraction, and tailnet scoping', () => {
  assert.equal(detectTailscalePlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), 'ios')
  assert.equal(detectTailscalePlatform({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)' }), 'ios')
  assert.equal(detectTailscalePlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 }), 'ios')
  assert.equal(detectTailscalePlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)', platform: 'MacIntel', maxTouchPoints: 0 }), 'macos')
  assert.equal(detectTailscalePlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile' }), 'android')
  assert.equal(isAndroidChrome('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile'), true)
  assert.equal(isAndroidChrome('Mozilla/5.0 (Linux; Android 15; Pixel 9) Firefox/131.0'), false)
  assert.equal(detectTailscalePlatform({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', maxTouchPoints: 0 }), 'other')

  // Platform override storage + subscription
  const storage = makeMemoryStorage()
  let notifications = 0
  const unsub = subscribeTailscalePlatformOverride(() => { notifications++ })
  assert.equal(getTailscalePlatformOverride(storage), null)
  assert.equal(resolveEffectivePlatform('macos', getTailscalePlatformOverride(storage)), 'macos')
  setTailscalePlatformOverride('android', storage)
  assert.equal(storage.getItem(TAILSCALE_PLATFORM_STORAGE_KEY), 'android')
  assert.equal(getTailscalePlatformOverride(storage), 'android')
  assert.equal(resolveEffectivePlatform('macos', getTailscalePlatformOverride(storage)), 'android')
  assert.equal(notifications, 1)
  setTailscalePlatformOverride(null, storage)
  assert.equal(getTailscalePlatformOverride(storage), null)
  unsub()

  // Action URLs
  assert.equal(ANDROID_TAILSCALE_URL, 'tailscale://navigate')
  assert.equal(ANDROID_CHROME_INTENT_URL, 'intent://navigate#Intent;scheme=tailscale;package=com.tailscale.ipn;end')
  assert.equal(buildAppleShortcutUrl(APPLE_SHORTCUT_NAME), 'shortcuts://run-shortcut?name=Connect%20TLDA')

  // Tailnet host extraction & scoping
  assert.equal(isTailnetHost('tlda.example-tailnet.ts.net'), true)
  assert.equal(isTailnetHost('BOX.MY-TAILNET.TS.NET'), true)
  assert.equal(isTailnetHost('ts.net'), false)
  assert.equal(isTailnetHost('tlda.example.com'), false)
  assert.equal(isTailnetHost('127.0.0.1'), false)

  assert.equal(
    extractTailnetHost(['https://public.example.com', 'https://tlda.example-tailnet.ts.net:8443/api']),
    'tlda.example-tailnet.ts.net',
  )

  const tailnet = resolveTailnetBackend({
    pages: 'store',
    database: { http: 'https://tlda.example-tailnet.ts.net' },
    store: { http: 'https://tlda.example-tailnet.ts.net' },
  })
  assert.equal(tailnet.enabled, true)
  assert.equal(tailnet.tailnetHost, 'tlda.example-tailnet.ts.net')
  assert.equal(tailnet.backendOrigin, 'https://tlda.example-tailnet.ts.net')

  const alternate = resolveTailnetBackend({
    pages: 'store',
    database: { http: 'https://reader.example.test' },
    appAddress: { primary: 'https://tlda.example-tailnet.ts.net', origin: 'https://reader.example.test' },
  })
  assert.equal(alternate.enabled, true)
  assert.equal(alternate.backendOrigin, 'https://reader.example.test')
  assert.equal(alternate.tailnetHost, 'tlda.example-tailnet.ts.net')

  // Public file-mode classroom reader MUST NOT require Tailscale even if a backend URL is .ts.net
  const fileMode = resolveTailnetBackend({
    pages: 'files',
    database: { http: 'https://tlda.example-tailnet.ts.net' },
    store: { http: 'https://tlda.example-tailnet.ts.net' },
  })
  assert.equal(fileMode.enabled, false)
  assert.equal(fileMode.reason, 'file-mode')

  // Non-tailnet store backend MUST NOT enable Tailscale-specific recovery
  const nonTailnet = resolveTailnetBackend({
    pages: 'store',
    database: { http: 'https://tlda.example.com' },
    store: { http: 'https://tlda.example.com' },
  })
  assert.equal(nonTailnet.enabled, false)
  assert.equal(nonTailnet.reason, 'non-tailnet')
})

test('incremental draft/position persistence survives eviction and never blindly replays unknown-outcome writes', () => {
  const storage = makeMemoryStorage()
  let now = 1_700_000_000_000
  const storeA = createRecoverySnapshotStore(storage, () => now)

  storeA.saveRoute({
    pathname: '/',
    search: '?project=paper-alpha',
    hash: '#sec-2',
    project: 'paper-alpha',
    roomId: 'doc-paper-alpha',
  })
  storeA.saveReadingPosition({
    roomId: 'doc-paper-alpha',
    camera: { x: -120, y: -840, z: 1.25 },
    pageId: 'page:page',
    tool: 'browse',
    scrollY: 420,
  })
  storeA.saveSourceEditorDraft({
    project: 'paper-alpha',
    file: 'paper.tex',
    text: 'Updated draft text while VPN was off',
    savedText: 'Original text',
    baseRevision: 'rev-1',
    selectionAnchor: 14,
  })
  assert.ok(storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY), 'snapshot written to persistent storage')

  // Simulate mobile browser eviction + fresh reopen reading the same storage
  const storeB = createRecoverySnapshotStore(storage, () => now + 60_000)
  assert.equal(storeB.getRoute()?.project, 'paper-alpha')
  assert.equal(storeB.getRoute()?.search, '?project=paper-alpha')
  assert.deepEqual(storeB.getReadingPosition('doc-paper-alpha')?.camera, { x: -120, y: -840, z: 1.25 })
  assert.equal(storeB.getSourceEditorDraft('paper-alpha', 'paper.tex')?.text, 'Updated draft text while VPN was off')
  assert.equal(storeB.getSourceEditorDraft('paper-alpha', 'paper.tex')?.baseRevision, 'rev-1')

  // Saving text identical to savedText clears the dirty draft
  storeB.saveSourceEditorDraft({
    project: 'paper-alpha',
    file: 'paper.tex',
    text: 'Original text',
    savedText: 'Original text',
    baseRevision: 'rev-1',
    selectionAnchor: 0,
  })
  assert.equal(storeB.getSourceEditorDraft('paper-alpha', 'paper.tex'), null)

  // Write outcome safety policy: never blindly replay non-idempotent writes whose server outcome is unknown
  assert.equal(isOperationIdempotentForReplay('chat'), true)
  assert.equal(isOperationIdempotentForReplay('prefs-set'), true)
  assert.equal(isOperationIdempotentForReplay('kick'), false)
  assert.equal(isOperationIdempotentForReplay('kill-session'), false)
  assert.equal(isOperationIdempotentForReplay('rename'), false)

  // Queued locally (never transmitted) -> safe to send on reconnect
  assert.equal(shouldAutoReplayWrite({ deliveryState: 'queued-locally', idempotent: false }), true)
  assert.equal(shouldAutoReplayWrite({ deliveryState: 'queued-locally', idempotent: true }), true)
  // Transmitted before disconnect (server outcome unknown):
  //   - idempotent (server dedupes on operation_id) -> safe to replay
  assert.equal(shouldAutoReplayWrite({ deliveryState: 'in-flight-unknown', idempotent: true }), true)
  //   - non-idempotent -> MUST NOT blindly replay!
  assert.equal(shouldAutoReplayWrite({ deliveryState: 'in-flight-unknown', idempotent: false }), false)
  // Terminal states -> never replay
  assert.equal(shouldAutoReplayWrite({ deliveryState: 'confirmed', idempotent: true }), false)
  assert.equal(shouldAutoReplayWrite({ deliveryState: 'rejected', idempotent: true }), false)

  storeB.recordUncertainWrite({
    id: 'op-kill-1',
    operation: 'kill-session',
    idempotent: false,
    transmittedAt: now,
  })
  assert.equal(storeB.getUncertainWrites().length, 1)
  assert.equal(storeB.getUncertainWrites()[0].deliveryState, 'in-flight-unknown')
  storeB.dismissUncertainWrite('op-kill-1')
  assert.equal(storeB.getUncertainWrites().length, 0)
})

test('SW policy bypasses /api/*, /ws/*, /sync/*, health probes, and caches SPA shell + built assets cleanly', () => {
  const origin = 'https://tlda.example-tailnet.ts.net'
  const ctx = { origin, scopePathname: '/' }

  // Strict bypasses
  const bypassUrls = [
    `${origin}/api/health`,
    `${origin}/api/health?_tlda_sw_bypass=1`,
    `${origin}/api/projects/demo`,
    `${origin}/ws/fleet`,
    `${origin}/sync/doc-demo`,
    `${origin}/source-sync/demo/paper.tex`,
    `${origin}/voice/deepgram-sdk`,
    `${origin}/health`,
    `${origin}/auth/login`,
    `${origin}/uploads/img.png`,
    `${origin}/docs/manifest.json`,
    `${origin}/docs/demo/paper-page-1.svg`,
    `${origin}/sw.js`,
    `${origin}/assets/index-12345678.js.map`,
    'https://cdn.jsdelivr.net/npm/marked/marked.min.js',
  ]
  for (const url of bypassUrls) {
    assert.equal(classifySwRequest({ url, method: 'GET', mode: 'cors' }, ctx), 'bypass', `expected bypass for ${url}`)
  }

  // Bypass on explicit query param or header even on navigation/asset URLs
  assert.equal(
    isSwBypassedUrl(`${origin}/?_tlda_sw_bypass=1`, { scopePathname: '/' }),
    true,
  )
  assert.equal(
    isSwBypassedUrl(`${origin}/assets/index-12345678.js`, {
      scopePathname: '/',
      headers: new Headers({ [SW_BYPASS_HEADER]: '1' }),
    }),
    true,
  )

  // Non-GET always bypasses
  assert.equal(classifySwRequest({ url: `${origin}/assets/index-12345678.js`, method: 'POST', mode: 'cors' }, ctx), 'bypass')

  // SPA navigations use network-first with shell fallback
  assert.equal(classifySwRequest({ url: `${origin}/`, method: 'GET', mode: 'navigate' }, ctx), 'navigate-shell')
  assert.equal(classifySwRequest({ url: `${origin}/?project=demo`, method: 'GET', mode: 'navigate' }, ctx), 'navigate-shell')
  assert.equal(classifySwRequest({ url: `${origin}/?resume=1`, method: 'GET', mode: 'navigate' }, ctx), 'navigate-shell')
  assert.equal(classifySwRequest({ url: `${origin}/docs/demo/app/ch1.html`, method: 'GET', mode: 'navigate' }, ctx), 'navigate-shell')

  // Built shell assets use cache-first
  assert.equal(classifySwRequest({ url: `${origin}/assets/index-12345678.js`, method: 'GET', mode: 'cors' }, ctx), 'cache-first-asset')
  assert.equal(classifySwRequest({ url: `${origin}/assets/index-12345678.css`, method: 'GET', mode: 'no-cors' }, ctx), 'cache-first-asset')
  assert.equal(classifySwRequest({ url: `${origin}/tlda-mark.svg`, method: 'GET', mode: 'no-cors' }, ctx), 'cache-first-asset')
  assert.equal(classifySwRequest({ url: `${origin}/manifest.webmanifest`, method: 'GET', mode: 'cors' }, ctx), 'cache-first-asset')

  // Navigation response caching filter
  assert.equal(shouldCacheNavigationResponse(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })), true)
  assert.equal(shouldCacheNavigationResponse(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })), false)
  assert.equal(shouldCacheNavigationResponse(new Response('error', { status: 500, headers: { 'content-type': 'text/html' } })), false)

  // Precache selection excludes pdfjs, sourcemaps, classroom-notebook.js
  assert.equal(isPrecacheAssetPath('assets/index-12345678.js'), true)
  assert.equal(isPrecacheAssetPath('assets/index-12345678.js.map'), false)
  assert.equal(isPrecacheAssetPath('assets/pdfjs/pdf.worker.min.mjs'), false)
  assert.equal(isPrecacheAssetPath('classroom-notebook.js'), false)
  const selected = selectPrecacheAssets(['assets/index-12345678.js', 'assets/index-12345678.js.map', 'assets/pdfjs/pdf.min.mjs', 'classroom-notebook.js'])
  assert.ok(selected.includes('./assets/index-12345678.js'))
  assert.ok(selected.includes('./tlda-mark.svg'))
  assert.ok(!selected.some(p => p.includes('pdfjs') || p.includes('classroom-notebook') || p.endsWith('.map')))

  // Generated sw.js parses as valid JS and uses ./ relative paths (compatible with VITE_BASE_PATH=./)
  const swCode = buildSwSource({ bundleFileNames: ['assets/index-12345678.js', 'assets/index-12345678.css'] })
  assert.doesNotThrow(() => new Function(swCode))
  assert.match(swCode, /\.\/assets\/index-12345678\.js/)
  assert.equal(computeSwUrl('/'), '/sw.js')
  assert.equal(computeSwUrl('./'), './sw.js')

  // Server headers and SPA fallback refusal for sw.js
  assert.equal(appAssetCacheControl('/app/dist/sw.js'), 'no-cache')
  assert.equal(spaFallbackRefusal('/sw.js'), 'service-worker')
})

type NavigationEvent = {
  request: { url: string; method: 'GET'; mode: 'navigate' }
  respondWith(response: Promise<Response>): void
  waitUntil(work: Promise<unknown>): void
}

for (const scenario of [
  { name: 'a full offline cache', failedFetches: 0, writeFails: true, expected: 'current shell', requests: 1, writes: 1 },
  { name: 'a connection restored during opening', failedFetches: 1, writeFails: false, expected: 'current shell', requests: 2, writes: 1 },
  { name: 'a connection still down', failedFetches: 2, writeFails: false, expected: 'older shell', requests: 2, writes: 0 },
]) {
  test(`the opening shell handles ${scenario.name}`, async () => {
    const origin = 'https://example.test'
    const html = (text: string) => new Response(text, { headers: { 'content-type': 'text/html' } })
    const handlers = new Map<string, (event: NavigationEvent) => void>()
    let attemptedFetches = 0
    let attemptedWrites = 0
    runInNewContext(buildSwSource(), {
      URL, Headers, Response, AbortController, setTimeout, clearTimeout,
      console: { warn: () => {} },
      fetch: async () => {
        if (++attemptedFetches <= scenario.failedFetches) throw new TypeError('Connection is down')
        return html('current shell')
      },
      self: {
        location: { origin },
        registration: { scope: `${origin}/` },
        addEventListener: (name: string, handler: (event: NavigationEvent) => void) => handlers.set(name, handler),
      },
      caches: { open: async () => ({
        match: async () => html('older shell'),
        put: async () => {
          attemptedWrites++
          if (scenario.writeFails) throw new DOMException('Cache storage is full', 'QuotaExceededError')
        },
      }) },
    })
    const handleFetch = handlers.get('fetch')
    assert.ok(handleFetch)
    const cacheWork: Promise<unknown>[] = []
    const response = await new Promise<Response>(resolve => handleFetch({
      request: { url: `${origin}/?project=notes`, method: 'GET', mode: 'navigate' },
      respondWith: resolve,
      waitUntil: work => cacheWork.push(work),
    }))
    assert.equal(await response.text(), scenario.expected)
    await Promise.all(cacheWork)
    assert.equal(attemptedFetches, scenario.requests)
    assert.equal(attemptedWrites, scenario.writes)
  })
}

test('recovery panel renders distinct states and PrefsTab search exposes Tailscale device setup', async () => {
  const dom = new JSDOM('<!doctype html>', { url: 'https://tlda.example-tailnet.ts.net/', pretendToBeVisual: true })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'tailnet-test',
      pages: 'store',
      database: { http: 'https://tlda.example-tailnet.ts.net', ws: 'wss://tlda.example-tailnet.ts.net' },
      store: { http: 'https://tlda.example-tailnet.ts.net', ws: 'wss://tlda.example-tailnet.ts.net' },
      licenseKey: '',
      basePath: '/',
    },
  })
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })

  try {
    const { TailscaleStartupRecoveryPanel } = await import('../src/tailscale/TailscaleRecoveryUI.tsx')
    const { TailscaleSetupGuide } = await import('../src/tailscale/TailscaleSetupGuide.tsx')

    const baseSnapshot = {
      enabled: true,
      backendOrigin: 'https://tlda.example-tailnet.ts.net',
      tailnetHost: 'tlda.example-tailnet.ts.net',
      checking: false,
      httpStatus: null,
      reason: 'network-error',
      detail: 'Failed to fetch',
      attemptCount: 1,
      nextRetryAt: null,
      lastCheckedAt: Date.now(),
      lastConnectedAt: null,
      disconnectedSince: Date.now(),
      recoveryCount: 0,
    }

    const unreachableHtml = renderToStaticMarkup(
      React.createElement(TailscaleStartupRecoveryPanel, {
        snapshot: { ...baseSnapshot, status: 'unreachable' },
        onRetry: () => {},
      }),
    )
    assert.match(unreachableHtml, /Can&#x27;t reach your server/)
    assert.match(unreachableHtml, /Open Tailscale/)
    assert.match(unreachableHtml, /Make this automatic on this device/)

    const authHtml = renderToStaticMarkup(
      React.createElement(TailscaleStartupRecoveryPanel, {
        snapshot: { ...baseSnapshot, status: 'auth-required', httpStatus: 403 },
        onRetry: () => {},
      }),
    )
    assert.match(authHtml, /Sign-in or access required/)
    assert.match(authHtml, /HTTP 403/)
    assert.doesNotMatch(authHtml, /Open Tailscale/)

    const serverErrHtml = renderToStaticMarkup(
      React.createElement(TailscaleStartupRecoveryPanel, {
        snapshot: { ...baseSnapshot, status: 'server-error', httpStatus: 502 },
        onRetry: () => {},
      }),
    )
    assert.match(serverErrHtml, /Server error/)
    assert.match(serverErrHtml, /HTTP 502/)
    assert.doesNotMatch(serverErrHtml, /Open Tailscale/)

    // Setup guide shows exact .ts.net host + simplified VPN On Demand + Detect MagicDNS hostnames instructions
    setTailscalePlatformOverride('ios', dom.window.localStorage)
    const iosGuideHtml = renderToStaticMarkup(
      React.createElement(TailscaleSetupGuide, { tailnetHost: 'tlda.example-tailnet.ts.net' }),
    )
    assert.match(iosGuideHtml, /tlda\.example-tailnet\.ts\.net/)
    assert.match(iosGuideHtml, /VPN On Demand/)
    assert.match(iosGuideHtml, /Detect MagicDNS hostnames/)
    assert.match(iosGuideHtml, /Do Nothing/)
    assert.doesNotMatch(iosGuideHtml, /shortcuts:\/\/run-shortcut/)

    // Android override shows direct tailscale://navigate + Chrome intent + honest note
    setTailscalePlatformOverride('android', dom.window.localStorage)
    const androidGuideHtml = renderToStaticMarkup(
      React.createElement(TailscaleSetupGuide, { tailnetHost: 'tlda.example-tailnet.ts.net' }),
    )
    assert.match(androidGuideHtml, /tailscale:\/\/navigate/)
    assert.match(androidGuideHtml, /intent:\/\/navigate#Intent;scheme=tailscale;package=com\.tailscale\.ipn;end/)
    assert.match(androidGuideHtml, /automatic return/i)

    // Composer draft flushes synchronously via flushAllComposerDrafts before mobile eviction
    const { saveComposerDraft, flushAllComposerDrafts, getComposerDraft, clearComposerDraft } = await import('../src/stores/composerDraftStore.ts')
    saveComposerDraft('chat:recovery-test', 'Unsent draft typed before switching to Tailscale')
    flushAllComposerDrafts()
    const rawSaved = dom.window.localStorage.getItem('tlda-chat-drafts')
    assert.ok(rawSaved && rawSaved.includes('Unsent draft typed before switching to Tailscale'))
    assert.equal(getComposerDraft('chat:recovery-test'), 'Unsent draft typed before switching to Tailscale')
    // Counterfactual: an idle tab calling flushAllComposerDrafts with no pending timer must not clobber another tab's storage
    dom.window.localStorage.setItem('tlda-chat-drafts', JSON.stringify({
      'chat:other-tab': { text: 'Other tab draft', ts: Date.now() },
    }))
    flushAllComposerDrafts()
    assert.match(dom.window.localStorage.getItem('tlda-chat-drafts') || '', /Other tab draft/)
    clearComposerDraft('chat:recovery-test')
  } finally {
    dom.window.close()
  }
})
