import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })

let lastShape: any = null
let lastMaximize: any = null
registerHooks({
  load(url, context, next) {
    const stub = (source: string) => ({ format: 'module' as const, shortCircuit: true, source })
    if (url.endsWith('/src/shapes/FleetChatShape.tsx')) {
      return stub(`
        export const FleetChatMounted = ({ shape, maximize }) => {
          globalThis.__TEST_CAPTURE__(shape, maximize)
          return React.createElement('button', { id: 'toggle-max', onClick: maximize?.toggle }, maximize?.maximized ? 'max' : 'min')
        }
      `)
    }
    if (url.endsWith('/src/overlays/IndexPreviewWindow.tsx')) return stub('export const IndexPreviewWindow = () => null')
    if (url.endsWith('/src/fleet/index-chat-links.ts')) return stub('export const indexChatLinks = () => ({})')
    if (url.endsWith('/src/fleet-data-adapter.ts')) return stub('export const useFleetIdentity = () => ({ id: "fleet:skip" })')
    if (url.endsWith('/src/livePerfUpload.ts')) return stub('export const postLivePerf = () => {}')
    if (url.endsWith('/src/livePerfViewer.ts')) return stub('export const readPerfContext = () => ({})')
    if (/\.css(?:\?raw)?$/.test(url)) return stub('export default ""')
    return next(url, context)
  },
})

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.invalid/?message=12570915', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  CustomEvent: dom.window.CustomEvent,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
  __TEST_CAPTURE__: (shape: any, maximize: any) => { lastShape = shape; lastMaximize = maximize },
})
Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'test', pages: 'store', basePath: '/', licenseKey: '',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
  },
})

const React = await import('react')
Object.assign(globalThis, { React })
const { act } = React
const { createRoot } = await import('react-dom/client')
const {
  IndexChatPanel,
  parseMessageLinkParam,
  resolveMessageDeepLink,
  resolveMessageLinkFilter,
} = await import('../src/fleet/StandaloneChatPanel')

const agents = [
  { id: 'fleet:skip', friendly_name: 'skip', human: true },
  { id: 'fleet:5d5e7b2e', friendly_name: 'ui-design-neon' },
  { id: 'fleet:3290de09', friendly_name: 'app-chief-iv' },
  { id: 'fleet:chatgpt-708e933437f16e06ad43181a', friendly_name: 'dot' },
]

test('parseMessageLinkParam accepts bare ids and canonical refs and rejects invalid values', () => {
  assert.deepEqual(parseMessageLinkParam('12570915'), { type: null, id: 12570915, canonical: '#12570915' })
  assert.deepEqual(parseMessageLinkParam('#12570615'), { type: null, id: 12570615, canonical: '#12570615' })
  assert.deepEqual(parseMessageLinkParam('chat#12570515'), { type: 'chat', id: 12570515, canonical: 'chat#12570515' })
  assert.deepEqual(parseMessageLinkParam('42'), { type: null, id: 42, canonical: '#42' })
  assert.equal(parseMessageLinkParam(''), null)
  assert.equal(parseMessageLinkParam('abc'), null)
  assert.equal(parseMessageLinkParam('0'), null)
  assert.equal(parseMessageLinkParam('-10'), null)
  assert.equal(parseMessageLinkParam('chat#abc'), null)
})

test('resolveMessageLinkFilter handles agent-to-dot and human-to-agent hydrated rows with or without roster', () => {
  const neonToDot = { id: 12570915, type: 'chat', from: 'fleet:5d5e7b2e', recipients: ['fleet:chatgpt-708e933437f16e06ad43181a'] }
  assert.deepEqual(resolveMessageLinkFilter(neonToDot, agents, 'fleet:skip'), [
    [['from', 'ui-design-neon']],
    [['to', 'ui-design-neon']],
  ])
  assert.deepEqual(resolveMessageLinkFilter(neonToDot, [], 'fleet:skip'), [
    [['to', 'fleet:5d5e7b2e']],
    [['from', 'fleet:5d5e7b2e']],
  ])

  const skipToNeon = { id: 12570999, type: 'chat', from: 'fleet:skip', recipients: ['fleet:5d5e7b2e'] }
  assert.deepEqual(resolveMessageLinkFilter(skipToNeon, agents, 'fleet:skip'), [
    [['from', 'ui-design-neon']],
    [['to', 'ui-design-neon']],
  ])
  assert.deepEqual(resolveMessageLinkFilter(skipToNeon, [], 'fleet:skip'), [
    [['to', 'fleet:5d5e7b2e']],
    [['from', 'fleet:5d5e7b2e']],
  ])
})

test('resolveMessageDeepLink fetches event + roster and reports 404/invalid/mismatch errors', async () => {
  const urls: string[] = []
  const okFetch = (async (url: string) => {
    urls.push(url)
    if (url.includes('/api/events/')) {
      return Response.json({
        event: { id: 12570915, type: 'chat', from: 'fleet:5d5e7b2e', recipients: ['fleet:chatgpt-708e933437f16e06ad43181a'] },
        amendments: [],
      })
    }
    if (url.includes('/api/fleet-table')) {
      return Response.json({ agents })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const ready = await resolveMessageDeepLink('chat#12570915', 'https://app.test', [], 'fleet:skip', okFetch)
  assert.deepEqual(ready, {
    status: 'ready',
    ref: 'chat#12570915',
    homeMessage: '12570915',
    filter: [[['from', 'ui-design-neon']], [['to', 'ui-design-neon']]],
  })
  assert.equal(urls[0], 'https://app.test/api/events/chat/12570915?versions=1')
  assert.match(urls[1], /\/api\/fleet-table\?filter=/)

  const bareUrls: string[] = []
  const missing = await resolveMessageDeepLink('99999999', '', [], 'fleet:skip', (async (url: string) => {
    bareUrls.push(url)
    return new Response('missing', { status: 404 })
  }) as typeof fetch)
  assert.deepEqual(missing, { status: 'error', ref: '#99999999', error: 'HTTP 404' })
  assert.equal(bareUrls[0], '/api/events/by-id/99999999?versions=1')

  const invalidCalls: string[] = []
  const invalid = await resolveMessageDeepLink('not-a-msg', '', [], 'fleet:skip', (async (url: string) => {
    invalidCalls.push(url)
    return new Response('', { status: 500 })
  }) as typeof fetch)
  assert.deepEqual(invalid, { status: 'error', ref: 'not-a-msg', error: 'invalid message reference' })
  assert.deepEqual(invalidCalls, [])

  const mismatch = await resolveMessageDeepLink('chat#12570915', '', [], 'fleet:skip', (async () =>
    Response.json({ event: { id: 12570915, type: 'delegate', from: 'fleet:5d5e7b2e' } })) as typeof fetch)
  assert.deepEqual(mismatch, { status: 'error', ref: 'chat#12570915', error: 'message unavailable' })
})

test('IndexChatPanel plumbs homeMessage with its own panelKey and auto-maximizes on phone only', async () => {
  const root = createRoot(document.getElementById('root')!)
  const origScreen = dom.window.screen
  const origMatchMedia = dom.window.matchMedia

  // Desktop viewport: not maximized.
  Object.defineProperty(dom.window, 'screen', { configurable: true, value: { width: 1280, height: 800 } })
  dom.window.matchMedia = () => ({ matches: false }) as MediaQueryList
  await act(async () => {
    root.render(<IndexChatPanel filter={[[['to', 'ui-design-neon']], [['from', 'ui-design-neon']]]} homeMessage="12570915" />)
  })
  assert.equal(lastShape.id, 'shape:standalone-chat:index:message:12570915')
  assert.equal(lastShape.meta?.homeMessage, '12570915')
  assert.equal(lastMaximize.maximized, false)
  assert.equal(document.querySelector('.index-chat-maximized'), null)

  await act(async () => { root.unmount() })

  // Phone viewport: opens maximized and stays restored after user taps toggle.
  Object.defineProperty(dom.window, 'screen', { configurable: true, value: { width: 390, height: 844 } })
  dom.window.matchMedia = (q: string) => ({ matches: q.includes('coarse') }) as MediaQueryList
  const phoneRoot = createRoot(document.getElementById('root')!)
  await act(async () => {
    phoneRoot.render(<IndexChatPanel filter={[[['to', 'ui-design-neon']], [['from', 'ui-design-neon']]]} homeMessage="12570915" />)
  })
  assert.equal(lastShape.id, 'shape:standalone-chat:index:message:12570915')
  assert.equal(lastShape.meta?.homeMessage, '12570915')
  assert.equal(lastMaximize.maximized, true)
  assert.ok(document.querySelector('.index-chat-maximized'))

  await act(async () => { document.getElementById('toggle-max')!.click() })
  assert.equal(lastMaximize.maximized, false)

  // Re-render with same homeMessage must not fight the user's Restore.
  await act(async () => {
    phoneRoot.render(<IndexChatPanel filter={[[['to', 'ui-design-neon']], [['from', 'ui-design-neon']]]} homeMessage="12570915" />)
  })
  assert.equal(lastMaximize.maximized, false)

  await act(async () => { phoneRoot.unmount() })
  Object.defineProperty(dom.window, 'screen', { configurable: true, value: origScreen })
  dom.window.matchMedia = origMatchMedia
})
