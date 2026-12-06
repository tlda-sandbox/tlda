import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'xterm') return { url: 'data:text/javascript,export class Terminal {}', shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    if (url.endsWith('/src/panels/TocTab.tsx')) {
      return { format: 'module', shortCircuit: true, source: 'export const VimModeToggle = () => null, ZoneWidthThumbControl = () => null' }
    }
    if (url.endsWith('/src/panels/VoiceMicrophonePicker.tsx')) {
      return { format: 'module', shortCircuit: true, source: 'export const VoiceMicrophonePicker = () => null' }
    }
    return next(url, context)
  },
})

test('Settings search opens the Advanced group on the matching surface', async () => {
  const dom = new JSDOM('<!doctype html>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'testing',
      database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
      store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    },
  })
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  const interval = globalThis.setInterval
  globalThis.setInterval = (...args) => interval(...args).unref()
  const Channel = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = class extends Channel {
    constructor(name: string) {
      super(name)
      this.unref()
    }
  }

  try {
    const { PrefsTab } = await import('../src/panels/PrefsTab.tsx')
    const render = (query: string) => {
      const page = renderToStaticMarkup(React.createElement(PrefsTab, { query, identityContent: () => null }))
      return new dom.window.DOMParser().parseFromString(page, 'text/html')
    }

    const initial = render('')
    assert.ok(initial.querySelector('.prefs-advanced button[aria-expanded="false"]'))
    assert.equal(initial.querySelector('.prefs-advanced .prefs-section-body'), null)

    const chat = render('chat bash')
    assert.equal(chat.querySelector('.prefs-section-label')?.textContent, 'Chat & Activity')
    assert.ok(chat.querySelector('.prefs-advanced button[aria-expanded="true"]'))
    assert.match(chat.querySelector('.prefs-advanced .prefs-section-body')?.textContent || '', /Bash/)

    const appearance = render('line height')
    assert.equal(appearance.querySelector('.prefs-section-label')?.textContent, 'Appearance')
    assert.match(appearance.querySelector('.prefs-advanced .prefs-section-body')?.textContent || '', /Line height/)
    assert.equal(render('nonexistent').querySelector('.panel-empty')?.textContent, 'No settings found')
  } finally {
    globalThis.setInterval = interval
    globalThis.BroadcastChannel = Channel
    dom.window.close()
  }
})
