import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'
import { getFormatConfig } from '../src/formatConfig'
import { markingLayerCaptures } from '../src/classroom/markingCapture'

// The settings panel's table-of-contents control comes with its stylesheet.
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
const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://classroom.test/' })
Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
  store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'files', basePath: '/' } })
dom.window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never
Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location,
  localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  matchMedia: dom.window.matchMedia, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true })

const CLASSROOM_TOOLS = ['select', 'draw', 'highlight', 'eraser', 'arrow', 'laser', 'hand', 'text', 'rectangle', 'ellipse', 'line']

// Skip: Classroom offers testing's presentation and annotation tools, not its
// document editing or fleet tools.
test('the Classroom toolbar is testing\'s tool list limited to presenting and annotating, in testing\'s order', async () => {
  const { classroomToolIds } = await import('../src/classroom/classroomTools')
  assert.deepEqual(classroomToolIds(), CLASSROOM_TOOLS)
  assert.deepEqual(classroomToolIds('slides'), CLASSROOM_TOOLS)
  const testing = [...new Set(getFormatConfig('html').tools)]
  assert.deepEqual(testing.filter(id => CLASSROOM_TOOLS.includes(id)), CLASSROOM_TOOLS, 'same order as testing')
  for (const kept of ['cluster', 'fleet-chat', 'fleet-agents', 'fleet-search', 'fleet-inbox', 'asset', 'playback-frame', 'text-select', 'math-note'])
    assert.ok(!classroomToolIds().includes(kept), `${kept} stays out of Classroom`)
})

test('the Classroom reader mounts that list as its toolbar', () => {
  const source = readFileSync(new URL('../src/classroom/ClassroomApp.tsx', import.meta.url), 'utf8')
  assert.match(source, /Toolbar: \(\) => <FormatToolbar toolIds=\{CLASSROOM_TOOL_IDS\} \/>/)
  assert.match(source, /const CLASSROOM_TOOL_IDS = classroomToolIds\(\)/)
})

// A mark-making tool that passes through a write-target layer draws on the
// book: in Classroom the shape is then moved mid-gesture, in testing it lands
// on the book whatever the write target is.
test('arrows, text, shapes and lines are drawn on the write-target layer', () => {
  for (const tool of ['arrow', 'text', 'geo', 'line', 'draw', 'highlight', 'eraser']) assert.equal(markingLayerCaptures(tool), true, tool)
  for (const tool of ['select', 'hand', 'laser', 'text-select', 'fleet-chat', 'zoom']) assert.equal(markingLayerCaptures(tool), false, tool)
})

test('Classroom reader settings survive a reload in this browser', async () => {
  localStorage.setItem('tlda-classroom-prefs', JSON.stringify({ 'cue-trigger-chapters': 'click', 'voice-backend': 'deepgram' }))
  const prefs = await import('../src/preferences')
  const { CLASSROOM_PREF_KEYS, CLASSROOM_PREFS_STORAGE_KEY } = await import('../src/classroom/classroomPrefs')
  const stop = prefs.keepPrefsInBrowser(CLASSROOM_PREF_KEYS, CLASSROOM_PREFS_STORAGE_KEY)
  assert.equal(prefs.getPref('cue-trigger-chapters'), 'click', 'a saved setting is read back')
  prefs.setPref('toc-button-mode', true)
  prefs.setPref('pen-tool-wheel', false)
  const saved = JSON.parse(localStorage.getItem(CLASSROOM_PREFS_STORAGE_KEY)!)
  assert.equal(saved['toc-button-mode'], true, 'a change is written')
  assert.equal(saved['pen-tool-wheel'], false, 'the pen tool wheel switches off in the Classroom browser')
  assert.ok(!('voice-backend' in saved), 'only Classroom settings are kept')
  stop()
})

test('the Classroom book panel has a settings tab with the reader settings and no fleet settings', async () => {
  const panel = readFileSync(new URL('../src/classroom/PublishedBookPanel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /prefsTab=\{query => <ClassroomSettings query=\{query\} \/>\}/, 'the book panel passes a settings tab, with its search')
  const React = await import('react')
  ;(globalThis as { React?: unknown }).React = React
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const { ClassroomSettings } = await import('../src/classroom/ClassroomSettings')
  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(React.createElement(ClassroomSettings)) })
  const titles = [...dom.window.document.querySelectorAll('.prefs-subsection-title')].map(node => node.textContent)
  assert.deepEqual(titles, ['Color scheme', 'Theme', 'Step cues', 'Table of contents', 'Pen'])
  assert.deepEqual(
    [...dom.window.document.querySelectorAll('select[aria-label="Theme"] option')].map(node => node.textContent),
    ['One', 'Fog', 'Warm', 'Power Company'],
    'Classroom Settings exposes only the four retained themes',
  )
  assert.match(dom.window.document.querySelector('.prefs-subsection:last-child')?.textContent || '', /Tool circle on pen hold/)
  const text = dom.window.document.body.textContent || ''
  for (const fleet of ['Agents panel', 'New chats', 'Voice', 'Bots', 'Account']) assert.ok(!text.includes(fleet), `${fleet} is not offered`)
  const dark = [...dom.window.document.querySelectorAll('button')].find(button => button.textContent === 'Dark')!
  await act(async () => { dark.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.equal(localStorage.getItem('tlda-color-scheme'), 'dark', 'the colour scheme is stored')
  assert.equal(dom.window.document.documentElement.getAttribute('data-theme'), 'dark', 'and applied')
  await act(async () => { root.render(React.createElement(ClassroomSettings, { query: 'hover' })) })
  assert.deepEqual([...dom.window.document.querySelectorAll('.prefs-subsection-title')].map(node => node.textContent), ['Step cues', 'Table of contents'],
    'the panel search narrows the settings')
  await act(async () => { root.render(React.createElement(ClassroomSettings, { paper: true })) })
  assert.deepEqual([...dom.window.document.querySelectorAll('.prefs-subsection-title')].map(node => node.textContent),
    ['Color scheme', 'Theme', 'Link previews', 'Table of contents', 'Pen'])
  const { CLASSROOM_PREF_KEYS, CLASSROOM_PREFS_STORAGE_KEY } = await import('../src/classroom/classroomPrefs')
  const { keepPrefsInBrowser } = await import('../src/preferences')
  const stop = keepPrefsInBrowser(CLASSROOM_PREF_KEYS, CLASSROOM_PREFS_STORAGE_KEY)
  const { linkPreviewMode } = await import('../src/previewEye')
  assert.equal(linkPreviewMode(), 'click')
  const hover = [...dom.window.document.querySelectorAll('[aria-label="Link previews"] button')].find(b => b.textContent === 'Hover the eye')!
  await act(async () => { hover.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.equal(linkPreviewMode(), 'hover')
  const saved = JSON.parse(localStorage.getItem(CLASSROOM_PREFS_STORAGE_KEY)!)
  assert.equal((await import('../src/readabilityProfile')).resolveReadabilityProfile(saved['readability-profiles']).linkPreview, 'hover')
  stop()
  assert.doesNotMatch(dom.window.document.body.textContent || '', /Compact ToC controls|Step cues/)
  await act(async () => { root.unmount() })
})

// Skip: the strip's controls "can be there. I just don't know why it's styled
// like that", then: they go where his controls are in testing, the faded icon
// stack at the bottom right.
test('the course controls sit behind one bottom-right icon, not a strip across the page', async () => {
  const source = readFileSync(new URL('../src/classroom/ClassroomApp.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /className="classroom-toolbar"/, 'no strip across the top')
  assert.match(source, /<ClassroomCourseButton label=/)
  const React = await import('react')
  ;(globalThis as { React?: unknown }).React = React
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const { ClassroomCourseButton } = await import('../src/classroom/ClassroomCourseButton')
  const host = dom.window.document.createElement('div')
  dom.window.document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(React.createElement(ClassroomCourseButton, { label: 'QTM 285' }, React.createElement('a', { href: '#register' }, 'Register for this class'))) })
  const button = host.querySelector('button.classroom-course-btn') as HTMLButtonElement
  assert.ok(button, 'one icon button')
  assert.equal(host.textContent, '', 'closed, only the icon shows')
  await act(async () => { button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.match(host.querySelector('[role=dialog]')?.textContent || '', /Register for this class/, 'open, the course controls show')
  await act(async () => { dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' })) })
  assert.equal(host.querySelector('[role=dialog]'), null, 'Escape closes it')
  await act(async () => { root.unmount() })
})
