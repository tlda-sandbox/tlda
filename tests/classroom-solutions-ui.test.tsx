import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'
import { solutionEntry } from '../src/classroom/solutionEntry'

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

const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://classroom.test/?course=qtm285' })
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

const PAST = '2026-01-21T23:59:00-05:00'
const FUTURE = '2999-01-21T23:59:00-05:00'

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

test('instructor Homeworks list shows "None yet" when no solution page exists, and honest open state when one does', async () => {
  const React = await import('react')
  const { ClassroomHomeworks, movingMeans } = await import('../src/classroom/ClassroomHomeworks')
  const status = {
    course: { id: 'qtm285', title: 'QTM 285', preferredName: 'Prof', createdAt: '' },
    assignments: [
      { id: 'hw-due-ready', courseId: 'qtm285', title: 'HW 0', dueAt: PAST, solutionsDocKey: 'solutions-hw-due-ready', bookPageFile: 'hw0.html', solutionsReady: true },
      { id: 'hw-due-missing', courseId: 'qtm285', title: 'HW 1', dueAt: PAST, solutionsDocKey: null, bookPageFile: null, solutionsReady: false },
      { id: 'hw-future-ready', courseId: 'qtm285', title: 'HW 2', dueAt: FUTURE, solutionsDocKey: 'solutions-hw-future-ready', bookPageFile: 'hw2.html', solutionsReady: true },
      { id: 'hw-future-missing', courseId: 'qtm285', title: 'HW 3', dueAt: FUTURE, solutionsDocKey: null, bookPageFile: null, solutionsReady: false },
    ],
    rows: [],
  }
  const { host, unmount } = await mount(React.createElement(ClassroomHomeworks, {
    courseId: 'qtm285',
    status,
    onChange: () => {},
  }))
  try {
    const rows = [...host.querySelectorAll('tbody tr')].slice(0, 4)
    const solutionCell = (title: string) => {
      const tr = rows.find(row => row.querySelector('th')?.textContent?.startsWith(title))
      assert.ok(tr, `missing row for ${title}`)
      return tr.querySelectorAll('td')[1]?.textContent?.trim() || ''
    }
    assert.match(solutionCell('HW 0'), /^Open since /)
    assert.equal(solutionCell('HW 1'), 'None yet')
    assert.equal(solutionCell('HW 2'), 'Open when it’s due')
    assert.equal(solutionCell('HW 3'), 'None yet')

    // movingMeans must not claim solutions open when no solution page exists.
    const now = Date.parse('2026-06-01T00:00:00Z')
    assert.deepEqual(movingMeans(Date.parse(FUTURE), Date.parse(PAST), [], now, false), [])
    assert.match(movingMeans(Date.parse(FUTURE), Date.parse(PAST), [], now, true)[0] || '', /solutions open/i)
  } finally {
    await unmount()
  }
})

test('student row shows Solutions link beside Notebook only when due and a solution page exists (handed-in or not)', async () => {
  const React = await import('react')
  const { ClassroomApp, studentSolutionsHref } = await import('../src/classroom/ClassroomApp')

  // Direct helper checks.
  assert.equal(studentSolutionsHref('https://classroom.test/?course=qtm285', {
    id: 'hw0', courseId: 'qtm285', title: 'HW 0', dueAt: FUTURE,
    solutionsDocKey: 'solutions-hw0', bookPageFile: 'hw0.html', solutionsReady: false,
  }, 'qtm285'), null)
  assert.equal(studentSolutionsHref('https://classroom.test/?course=qtm285', {
    id: 'hw0', courseId: 'qtm285', title: 'HW 0', dueAt: PAST,
    solutionsDocKey: 'solutions-hw0', bookPageFile: 'hw0.html', solutionsReady: false,
  }, 'qtm285'), null)
  assert.equal(studentSolutionsHref('https://classroom.test/?course=qtm285', {
    id: 'hw0', courseId: 'qtm285', title: 'HW 0', dueAt: PAST,
    solutionsDocKey: 'solutions-hw0', bookPageFile: 'hw0.html', solutionsReady: true,
  }, 'qtm285'), '/?course=qtm285&privateProject=solutions-hw0&location=hw0.html')

  routes.clear()
  routes.set('/me', { status: 200, body: { role: 'student', studentId: 'qtm285:bo', courseId: 'qtm285', displayName: 'Bo', preferredName: 'Bo' } })
  routes.set('/courses/qtm285/status', {
    status: 200,
    body: {
      course: { id: 'qtm285', title: 'QTM 285', preferredName: 'Prof', createdAt: '' },
      viewer: { role: 'student' },
      assignments: [
        { id: 'hw-handed-due-ready', courseId: 'qtm285', title: 'HW 0', dueAt: PAST, solutionsDocKey: 'solutions-hw0', bookPageFile: 'hw0.html', solutionsReady: true },
        { id: 'hw-not-handed-due-ready', courseId: 'qtm285', title: 'HW 1', dueAt: PAST, solutionsDocKey: 'solutions-hw1', bookPageFile: 'hw1.html', solutionsReady: true },
        { id: 'hw-due-missing', courseId: 'qtm285', title: 'HW 2', dueAt: PAST, solutionsReady: false },
        { id: 'hw-before-due', courseId: 'qtm285', title: 'HW 3', dueAt: FUTURE, solutionsLocked: true, solutionsReady: false },
      ],
      rows: [{
        id: 'qtm285:bo',
        displayName: 'Bo',
        assignments: [
          { assignmentId: 'hw-handed-due-ready', state: 'submitted', contentRef: 'sub-0', submittedAt: PAST },
          { assignmentId: 'hw-not-handed-due-ready', state: 'not-submitted' },
          { assignmentId: 'hw-due-missing', state: 'not-submitted' },
          { assignmentId: 'hw-before-due', state: 'submitted', contentRef: 'sub-3', submittedAt: PAST },
        ],
      }],
    },
  })

  const { host, unmount } = await mount(React.createElement(ClassroomApp))
  try {
    const cells = [...host.querySelectorAll('.classroom-gradebook tbody tr td')]
    assert.equal(cells.length, 4)
    const linkLabels = (td: Element) => [...td.querySelectorAll('a')].map(a => a.textContent?.trim())
    const linkHrefs = (td: Element) => [...td.querySelectorAll('a')].map(a => a.getAttribute('href'))

    // Handed in + due + solution page exists -> Notebook + Solutions.
    assert.deepEqual(linkLabels(cells[0]), ['Notebook', 'Solutions'])
    assert.equal(linkHrefs(cells[0])[1], '/?course=qtm285&privateProject=solutions-hw0&location=hw0.html')

    // NOT handed in + due + solution page exists -> Notebook + Solutions.
    assert.deepEqual(linkLabels(cells[1]), ['Notebook', 'Solutions'])
    assert.equal(linkHrefs(cells[1])[1], '/?course=qtm285&privateProject=solutions-hw1&location=hw1.html')

    // Due + NO solution page -> Notebook only.
    assert.deepEqual(linkLabels(cells[2]), ['Notebook'])

    // Before due -> Notebook only.
    assert.deepEqual(linkLabels(cells[3]), ['Notebook'])
  } finally {
    await unmount()
  }
})

test('solutionEntry resolves a single-page HTML private solution placed on the class server', async () => {
  const storeBase = 'https://store.example'
  const fetchPage: typeof fetch = async input => {
    const url = String(input)
    if (url === `${storeBase}/docs/solutions-hw0/page-info.json`) {
      return Response.json([{ file: 'hw0-solutions.html', title: 'Homework 0', width: 1041, height: 1000, format: 'html', variant: 'solutions' }])
    }
    if (url === `${storeBase}/docs/solutions-hw0/document-manifest.json`) {
      return Response.json({
        source: { format: 'html', renderer: 'identity' },
        document: { format: 'html' },
        pages: [{ file: 'hw0-solutions.html', width: 1041, height: 1000, format: 'html', title: 'Homework 0' }],
      })
    }
    return new Response('', { status: 404 })
  }
  const page = await solutionEntry({
    id: 'hw0', courseId: 'qtm285', title: 'Homework 0', dueAt: PAST,
    solutionsDocKey: 'solutions-hw0', bookPageFile: 'hw0-solutions.html', solutionsReady: true,
  }, { storeBase, fetchPage })
  assert.equal(page.documentKey, 'solutions-hw0')
  assert.equal(page.file, 'hw0-solutions.html')
  assert.equal(page.variant, 'solutions')
})
