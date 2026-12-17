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

    const { FAMILY_KEY, SCHEME_KEY, getStoredFamily } = await import('../src/hooks/useFleetTheme.ts')
    localStorage.setItem(SCHEME_KEY, 'dark')
    for (const retired of ['lilac', 'mono', 'blue']) {
      localStorage.setItem(FAMILY_KEY, retired)
      assert.equal(getStoredFamily(), null)
      assert.equal(localStorage.getItem(FAMILY_KEY), '')
      assert.equal(localStorage.getItem(SCHEME_KEY), 'dark')
    }
    const initial = render('')
    assert.deepEqual([...initial.querySelectorAll('select[aria-label="Theme"] option')].map(o => o.textContent),
      ['One', 'Fog', 'Warm', 'Power Company'])
    assert.equal(initial.querySelector('.prefs-section--open .prefs-section-summary'), null)
    assert.ok(initial.querySelector('.prefs-section--closed .prefs-section-summary'))
    assert.equal(initial.querySelector('.prefs-choice-row [aria-label="Color scheme"]')?.parentElement?.firstElementChild?.textContent, 'Scheme')
    assert.equal(initial.querySelector('.prefs-choice-row select')?.getAttribute('aria-label'), 'Theme')
    assert.deepEqual(
      [...initial.querySelectorAll('[aria-label="Focus"] button')].map(b => b.textContent),
      ['Everything', 'Discussion + thinking', 'Discussion'],
    )
    assert.equal(initial.body.textContent?.includes('Quiet chrome'), false)
    assert.ok(initial.querySelector('.prefs-advanced button[aria-expanded="false"]'))
    assert.equal(initial.querySelector('.prefs-advanced .prefs-section-body'), null)

    const focusSearch = render('focus')
    assert.equal(focusSearch.querySelector('.prefs-section-label')?.textContent, 'Appearance')
    assert.ok(focusSearch.querySelector('[aria-label="Focus"]'))
    assert.deepEqual(
      [...focusSearch.querySelectorAll('.prefs-content-opacity input')].map(input => [
        input.labels?.[0].textContent, input.value, input.disabled,
      ]),
      [['Foreground opacity', '80', false], ['Background opacity', '25', true]],
    )
    assert.ok(render('background opacity').querySelector('#prefs-background-opacity'))

    const chat = render('chat bash')
    assert.equal(chat.querySelector('.prefs-section-label')?.textContent, 'Chat & Activity')
    assert.ok(chat.querySelector('.prefs-advanced button[aria-expanded="true"]'))
    assert.match(chat.querySelector('.prefs-advanced .prefs-section-body')?.textContent || '', /Bash/)

    const appearance = render('line height')
    assert.equal(appearance.querySelector('.prefs-section-label')?.textContent, 'Appearance')
    assert.match(appearance.querySelector('.prefs-advanced .prefs-section-body')?.textContent || '', /Line height/)

    const touchResize = render('touch resize')
    assert.equal(touchResize.querySelector('.prefs-section-label')?.textContent, 'Devices & System')
    assert.ok(touchResize.querySelector('canvas[aria-label="Touch resize elastic curve"]'))
    assert.ok(touchResize.querySelector('#prefs-touch-resize-breakout'))
    assert.ok(touchResize.querySelector('#prefs-touch-resize-relock'))

    const tailscale = render('tailscale')
    assert.equal(tailscale.querySelector('.prefs-section-label')?.textContent, 'Devices & System')
    assert.ok(tailscale.querySelector('[data-testid="tailscale-setup-guide"]'))

    assert.equal(render('nonexistent').querySelector('.panel-empty')?.textContent, 'No settings found')
  } finally {
    globalThis.setInterval = interval
    globalThis.BroadcastChannel = Channel
    dom.window.close()
  }
})
