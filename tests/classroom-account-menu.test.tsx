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
const statusWithHandin = {
  course: { id: 'qtm285', title: 'QTM 285' },
  assignments: [{ id: 'hw1', courseId: 'qtm285', title: 'Homework 1', dueAt: null }],
  rows: [{ id: 'ada', displayName: 'Ada Lovelace', layerScope: 'student',
    assignments: [{ assignmentId: 'hw1', state: 'ungraded', contentRef: 'ref', submittedAt: '2026-12-01T00:00:00Z' }] }],
  counts: { ungraded: 1 },
}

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

// Skip: one context-sensitive account menu. Signed out it offers only
// signed-out actions — passkey sign-in, registration, and a collapsed
// credential fallback — and never the signed-in controls.
test('the signed-out menu shows sign-in and registration, and no signed-in controls', async () => {
  routes.clear()
  routes.set('/courses/qtm285/browser-accounts', { status: 200, body: { accounts: [] } })
  const React = await import('react')
  const { ClassroomAccountMenu } = await import('../src/classroom/ClassroomAccountMenu')
  const { host, unmount } = await renderMenu(React.createElement(ClassroomAccountMenu, { identity: null, registerHref: 'https://class.test/register' }))
  try {
    const menu = host.querySelector('.classroom-account')
    assert.ok(menu, 'the menu renders signed out')
    const passkey = [...menu.querySelectorAll('button')].find(button => button.textContent === 'Sign in with passkey')
    assert.ok(passkey, 'passkey sign-in is offered')
    assert.ok(passkey.classList.contains('classroom-account-primary'), 'as the primary action')
    assert.equal(menu.querySelector('.classroom-account-register')?.textContent, 'Register for this class')
    const credential = menu.querySelector('details.classroom-account-credential')
    assert.ok(credential, 'the credential fallback is a collapsed disclosure')
    assert.equal((credential as HTMLDetailsElement).open, false)
    assert.ok(credential.querySelector('input[type=password]'), 'holding the password form')
    const text = menu.textContent || ''
    for (const signedIn of ['Sign out', 'Save a passkey', 'Save another passkey', 'Another device', 'Switch / add account', 'Signed in as'])
      assert.ok(!text.includes(signedIn), `signed out shows no ${signedIn}`)
  } finally { await unmount() }
})

// Skip: "when i'm signed in it shouldn't ask me to sign in". Signed in, the
// passkey button and credential form live only behind the collapsed switch
// disclosure — never inline beside Sign out.
test('the signed-in menu shows identity, passkeys, another device, and sign-out — with sign-in only behind Switch', async () => {
  routes.clear()
  routes.set('/courses/qtm285/browser-accounts', { status: 200, body: { accounts: [{ id: 'student:grace', displayName: 'Grace Hopper' }] } })
  routes.set('/courses/qtm285/passkeys', { status: 200, body: { passkeys: [{ id: 'pk1', label: 'Ada\u2019s MacBook', rpId: 'x', transports: [], createdAt: '', lastUsedAt: null }] } })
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
    assert.ok(menu.textContent?.includes('Add this class on another device'), 'another-device controls')
    assert.ok([...menu.querySelectorAll('button')].some(button => button.textContent === 'Sign out'), 'sign-out')
    const passkeyButtons = [...menu.querySelectorAll('button')].filter(button => button.textContent === 'Sign in with passkey')
    assert.equal(passkeyButtons.length, 1, 'exactly one passkey sign-in button')
    assert.ok(passkeyButtons[0].closest('details.classroom-account-switch'), 'and it lives behind the switch disclosure')
    const passwords = [...menu.querySelectorAll('input[type=password]')]
    assert.equal(passwords.length, 1, 'exactly one credential form')
    assert.ok(passwords[0].closest('details.classroom-account-switch'), 'also behind the switch disclosure')
    const sw = menu.querySelector('details.classroom-account-switch') as HTMLDetailsElement
    assert.ok(sw, 'the switch section renders collapsed')
    assert.equal(sw.open, false)
    assert.ok(sw.textContent?.includes('Grace Hopper'), 'listing the saved alternate account')
    assert.ok(!menu.textContent?.includes('Register for this class'), 'no registration while signed in')
  } finally {
    dom.window.localStorage.removeItem('tlda-classroom-token:qtm285')
    await unmount()
  }
})

test('the signed-in instructor menu offers the marking handoff, not the student transfer', async () => {
  routes.clear()
  routes.set('/courses/qtm285/browser-accounts', { status: 200, body: { accounts: [] } })
  routes.set('/courses/qtm285/passkeys', { status: 200, body: { passkeys: [] } })
  routes.set('/courses/qtm285/status', { status: 200, body: statusWithHandin })
  const React = await import('react')
  const { ClassroomAccountMenu } = await import('../src/classroom/ClassroomAccountMenu')
  const { host, unmount } = await renderMenu(React.createElement(ClassroomAccountMenu, { identity: instructorSkip }))
  try {
    const menu = host.querySelector('.classroom-account') as HTMLElement
    assert.match(menu.querySelector('.classroom-account-identity')?.textContent || '', /Signed in as Skip/)
    assert.ok(menu.textContent?.includes('Save a passkey'), 'first passkey can be saved')
    const options = [...menu.querySelectorAll('select option')].map(option => option.textContent)
    assert.ok(options.includes('Homework 1'), `handed-in homework is offered for handoff, got ${options}`)
    assert.ok(menu.textContent?.includes('Get a sign-in link for another device'), 'handoff control')
    assert.ok(!menu.textContent?.includes('Add this class on another device'), 'no student transfer for the instructor')
  } finally { await unmount() }
})

test('the account chip opens the one menu on both views, and Escape closes it', async () => {
  routes.clear()
  routes.set('/courses/qtm285/browser-accounts', { status: 200, body: { accounts: [] } })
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
