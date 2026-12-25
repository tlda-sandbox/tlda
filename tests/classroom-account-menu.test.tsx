import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

// The account menu's stylesheet comes with its component.
registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
  return next(url, context)
} })
// tldraw opens a BroadcastChannel for user preferences when it loads. Left
// open it keeps this process running after the last test, so it must not.
const NodeBroadcastChannel = globalThis.BroadcastChannel
globalThis.BroadcastChannel = class extends NodeBroadcastChannel {
  constructor(name: string) { super(name); this.unref() }
}
test.after(() => dom.window.close())
const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://classroom.test/?course=qtm285' })
Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
  store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'files', basePath: '/' } })
dom.window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location,
  localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  matchMedia: dom.window.matchMedia, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true })

// This browser supports passkeys, so the passkey branches render.
Object.defineProperty(dom.window, 'PublicKeyCredential', { value: function () {}, configurable: true })
Object.defineProperty(dom.window.navigator, 'credentials', { value: { create: async () => ({}), get: async () => ({}) }, configurable: true })

type Route = { status: number; body: unknown }
const routes = new Map<string, Route>()
const jsonResponse = (route: Route) => ({
  ok: route.status >= 200 && route.status < 300,
  status: route.status,
  headers: { get: () => 'application/json' },
  json: async () => route.body,
})
globalThis.fetch = (async (url: unknown) => {
  const path = String(url).replace('https://example.test/api/classroom', '')
  return jsonResponse(routes.get(path) || { status: 404, body: {} })
}) as typeof fetch

const tick = () => new Promise(resolve => setTimeout(resolve, 10))

const studentAda = { role: 'student', studentId: 'ada', courseId: 'qtm285', displayName: 'Ada Lovelace', preferredName: 'Ada' }
const instructorSkip = { role: 'instructor', instructorId: 'instructor', courseId: 'qtm285', preferredName: 'Skip' }
const adaPasskey = { id: 'pk1', label: 'Ada\u2019s MacBook', rpId: 'x', transports: [], createdAt: '', lastUsedAt: null }

async function renderMenu(element: React.ReactElement) {
  const React = await import('react')
  ;(globalThis as { React?: unknown }).React = React
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const host = dom.window.document.createElement('div')
  dom.window.document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(element); await tick(); await tick() })
  return { host, unmount: async () => { await act(async () => { root.unmount() }); host.remove() } }
}

// The browser signs in with passkeys only. Signed out, the one menu offers
// only Sign in with passkey and Register for this class — no credential box,
// no switching, no device transfer, none of the signed-in controls.
test('the signed-out menu shows only passkey sign-in and registration', async () => {
  routes.clear()
  const React = await import('react')
  const { ClassroomAccountMenu } = await import('../src/classroom/ClassroomAccountMenu')
  const { host, unmount } = await renderMenu(React.createElement(ClassroomAccountMenu, { identity: null, registerHref: 'https://class.test/register' }))
  try {
    const menu = host.querySelector('.classroom-account') as HTMLElement
    assert.ok(menu, 'the menu renders signed out')
    const passkey = [...menu.querySelectorAll('button')].find(button => button.textContent === 'Sign in with passkey')
    assert.ok(passkey, 'passkey sign-in is offered')
    assert.ok(passkey.classList.contains('classroom-account-primary'), 'as the primary action')
    assert.equal(menu.querySelector('.classroom-account-register')?.textContent, 'Register for this class')
    assert.equal(menu.querySelectorAll('input').length, 0, 'no credential box')
    assert.equal(menu.querySelectorAll('details').length, 0, 'no nested disclosures')
    const text = menu.textContent || ''
    for (const gone of ['Sign out', 'Save a passkey', 'Save another passkey', 'Another device', 'Switch', 'Add account',
      'Connect Positron', 'Signed in as', 'Classroom credential'])
      assert.ok(!text.includes(gone), `signed out shows no ${gone}`)
  } finally { await unmount() }
})

// Signed in, the menu shows identity, passkeys, the student Positron link, and
// sign-out — and no way to sign in, because there is nothing to sign in to.
test('the signed-in student menu shows identity, passkeys, Positron, and sign-out — and no sign-in', async () => {
  routes.clear()
  routes.set('/courses/qtm285/passkeys', { status: 200, body: { passkeys: [adaPasskey] } })
  dom.window.localStorage.setItem('tlda-classroom-token:qtm285', 'ada-test')
  const React = await import('react')
  const { ClassroomAccountMenu } = await import('../src/classroom/ClassroomAccountMenu')
  const { host, unmount } = await renderMenu(React.createElement(ClassroomAccountMenu, { identity: studentAda }))
  try {
    const menu = host.querySelector('.classroom-account') as HTMLElement
    assert.ok(menu, 'the menu renders signed in')
    assert.match(menu.querySelector('.classroom-account-identity')?.textContent || '', /Signed in as Ada Lovelace/)
    assert.ok(menu.textContent?.includes('Save another passkey'), 'passkeys section with the saved passkey')
    assert.ok(menu.textContent?.includes('Ada\u2019s MacBook'), 'naming the saved passkey')
    const positron = menu.querySelector('.classroom-account-positron')
    assert.equal(positron?.textContent, 'Connect Positron')
    assert.match(positron?.getAttribute('href') || '', /^positron:/, 'linking the token into Positron')
    assert.ok([...menu.querySelectorAll('button')].some(button => button.textContent === 'Sign out'), 'sign-out')
    assert.equal(menu.querySelectorAll('input').length, 0, 'no credential box')
    assert.equal(menu.querySelectorAll('details').length, 0, 'no nested disclosures')
    const text = menu.textContent || ''
    for (const gone of ['Sign in with passkey', 'Register for this class', 'Another device', 'Switch', 'Add account', 'Classroom credential'])
      assert.ok(!text.includes(gone), `signed in shows no ${gone}`)
  } finally {
    dom.window.localStorage.removeItem('tlda-classroom-token:qtm285')
    await unmount()
  }
})

test('a student with no token in this browser gets no Positron link', async () => {
  routes.clear()
  routes.set('/courses/qtm285/passkeys', { status: 200, body: { passkeys: [] } })
  dom.window.localStorage.removeItem('tlda-classroom-token:qtm285')
  const React = await import('react')
  const { ClassroomAccountMenu } = await import('../src/classroom/ClassroomAccountMenu')
  const { host, unmount } = await renderMenu(React.createElement(ClassroomAccountMenu, { identity: studentAda }))
  try {
    const menu = host.querySelector('.classroom-account') as HTMLElement
    assert.match(menu.textContent || '', /Signed in as Ada Lovelace/)
    assert.equal(menu.querySelector('.classroom-account-positron'), null, 'no token, no Positron link')
    assert.ok(menu.textContent?.includes('Save a passkey'), 'first passkey can still be saved')
  } finally { await unmount() }
})

test('the signed-in instructor menu shows identity, passkeys, and sign-out — and no student controls', async () => {
  routes.clear()
  routes.set('/courses/qtm285/passkeys', { status: 200, body: { passkeys: [] } })
  const React = await import('react')
  const { ClassroomAccountMenu } = await import('../src/classroom/ClassroomAccountMenu')
  const { host, unmount } = await renderMenu(React.createElement(ClassroomAccountMenu, { identity: instructorSkip }))
  try {
    const menu = host.querySelector('.classroom-account') as HTMLElement
    assert.match(menu.querySelector('.classroom-account-identity')?.textContent || '', /Signed in as Skip/)
    assert.ok(menu.textContent?.includes('Save a passkey'), 'first passkey can be saved')
    assert.ok([...menu.querySelectorAll('button')].some(button => button.textContent === 'Sign out'), 'sign-out')
    const text = menu.textContent || ''
    for (const gone of ['Connect Positron', 'Sign in with passkey', 'Register for this class', 'Another device', 'Switch', 'Classroom credential'])
      assert.ok(!text.includes(gone), `instructor sees no ${gone}`)
    assert.equal(menu.querySelectorAll('input').length, 0, 'no credential box')
  } finally { await unmount() }
})

test('the account chip opens the one menu on both views, and Escape closes it', async () => {
  routes.clear()
  const React = await import('react')
  const { act } = React
  const { ClassroomAccountChip } = await import('../src/classroom/ClassroomAccountMenu')
  const { host, unmount } = await renderMenu(React.createElement(ClassroomAccountChip, { identity: null, registerHref: 'https://class.test/register' }))
  try {
    const chip = host.querySelector('button.classroom-account-chip') as HTMLButtonElement
    assert.ok(chip, 'the chip renders')
    assert.match(chip.textContent || '', /Sign in/)
    assert.equal(host.querySelector('[role=dialog]'), null, 'closed, only the chip shows')
    await act(async () => { chip.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); await tick() })
    assert.match(host.querySelector('[role=dialog]')?.textContent || '', /Register for this class/, 'open, the account menu shows')
    await act(async () => { dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' })) })
    assert.equal(host.querySelector('[role=dialog]'), null, 'Escape closes it')
  } finally { await unmount() }
})
