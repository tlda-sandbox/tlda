import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

registerHooks({ load(url, context, next) {
  if (/\.css(?:[?#]|$)/i.test(url)) return { format: 'module', source: 'export default ""', shortCircuit: true }
  if (/\/bundledKatexCss\.ts(?:[?#]|$)/.test(url)) return { format: 'module', source: 'export const bundledKatex = { css: "", fonts: {} }', shortCircuit: true }
  return next(url, context)
} })

const NodeBroadcastChannel = globalThis.BroadcastChannel
globalThis.BroadcastChannel = class extends NodeBroadcastChannel {
  constructor(name: string) { super(name); this.unref() }
}
const origSetInterval = globalThis.setInterval
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const handle = origSetInterval(...args)
  handle.unref?.()
  return handle
}) as typeof setInterval

const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://classroom.test/app.html?course=qtm285-spring27' })
test.after(() => dom.window.close())

Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'test',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '',
    pages: 'files',
    basePath: '/',
  },
})
dom.window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true })
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  location: dom.window.location,
  history: dom.window.history,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  matchMedia: dom.window.matchMedia,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
})

type Route = { status: number; body: unknown }
const routes = new Map<string, Route>()
const mockFetch = (async (input: unknown) => {
  const url = String(input)
  if (url.endsWith('/api/log')) return new Response('', { status: 204 })
  const key = url.replace('https://example.test/api/classroom', '').split('?')[0]
  const route = routes.get(key) || { status: 404, body: { error: 'Not found' } }
  return Response.json(route.body, { status: route.status })
}) as typeof fetch
globalThis.fetch = mockFetch
dom.window.fetch = mockFetch

const tick = () => new Promise(resolve => setTimeout(resolve, 25))

async function mount(element: React.ReactElement) {
  const React = await import('react')
  ;(globalThis as { React?: unknown }).React = React
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const host = dom.window.document.createElement('div')
  dom.window.document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(element); await tick(); await tick() })
  return {
    host,
    unmount: () => act(async () => { root.unmount(); host.remove() }),
  }
}

test('unsigned-in visitor on /app.html?course=<id> sees the course join/sign-in page instead of an empty screen', async () => {
  const React = await import('react')
  const { ClassroomApp } = await import('../src/classroom/ClassroomApp')

  routes.clear()
  routes.set('/me', { status: 401, body: { error: 'Unauthorized' } })
  routes.set('/courses/open', { status: 200, body: { courses: [{ id: 'qtm285-spring27', title: 'QTM 285 Spring 27' }] } })
  routes.set('/courses/qtm285-spring27/instructors/names', { status: 200, body: { names: ['Prof'] } })

  const { host, unmount } = await mount(React.createElement(ClassroomApp))
  try {
    assert.ok(host.querySelector('.classroomRegistration'), 'expected ClassroomRegistration view for unsigned-in ?course=<id>')
    assert.match(host.textContent || '', /QTM 285 Spring 27/)
  } finally {
    await unmount()
  }
})

test('signed-in student and instructor on /app.html?course=<id> still open the course gradebook view', async () => {
  const React = await import('react')
  const { ClassroomApp } = await import('../src/classroom/ClassroomApp')

  for (const identity of [
    { role: 'student', studentId: 'qtm285-spring27:ada', courseId: 'qtm285-spring27', displayName: 'Ada', preferredName: 'Ada' },
    { role: 'instructor', instructorId: 'qtm285-spring27:prof', courseId: 'qtm285-spring27', displayName: 'Prof', preferredName: 'Prof' },
  ]) {
    routes.clear()
    routes.set('/me', { status: 200, body: identity })
    routes.set('/courses/qtm285-spring27/status', {
      status: 200,
      body: {
        course: { id: 'qtm285-spring27', title: 'QTM 285 Spring 27' },
        viewer: { role: identity.role },
        assignments: [{ id: 'hw0', courseId: 'qtm285-spring27', title: 'HW 0', dueAt: '2027-01-21T23:59:00-05:00' }],
        rows: [{ id: 'qtm285-spring27:ada', displayName: 'Ada', layerScope: 'student', assignments: [{ assignmentId: 'hw0', state: 'not-submitted' }] }],
        counts: {},
      },
    })
    const { host, unmount } = await mount(React.createElement(ClassroomApp))
    try {
      assert.equal(host.querySelector('.classroomRegistration'), null, `${identity.role} must not see registration`)
      assert.ok(host.querySelector('.classroom-gradebook'), `${identity.role} must see gradebook`)
    } finally {
      await unmount()
    }
  }
})
