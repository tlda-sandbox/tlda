import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import postcss from 'postcss'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return next(url, context)
  },
})

const fleetChatCss = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
const themesCss = readFileSync(new URL('../src/themes.css', import.meta.url), 'utf8')
const chatShapeSource = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
const inboxShapeSource = readFileSync(new URL('../src/shapes/FleetInboxShape.tsx', import.meta.url), 'utf8')

function ruleDecls(css: string, selector: string, media?: string): Record<string, string> {
  const root = postcss.parse(css)
  const out: Record<string, string> = {}
  root.walkRules(rule => {
    if ((rule.parent?.type === 'atrule' ? rule.parent.params : undefined) !== media) return
    if (!rule.selectors.includes(selector)) return
    rule.walkDecls(decl => { out[decl.prop] = decl.value })
  })
  return out
}

test('composer textarea inherits --fleet-base-font (not hardcoded 11px) and matches .fleet-chat-input-underlay', async () => {
  const dom = new JSDOM(`<!doctype html><style>${themesCss}\n${fleetChatCss}</style><div id="root"></div>`, {
    url: 'https://tlda.test/',
    pretendToBeVisual: true,
  })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'testing',
      database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
      store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    },
  })
  const interval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => interval(...args).unref()) as typeof setInterval
  const Channel = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = class extends Channel {
    constructor(name: string) {
      super(name)
      this.unref()
    }
  }
  const prevGlobals = {
    React: (globalThis as Record<string, unknown>).React,
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    HTMLElement: globalThis.HTMLElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    HTMLElement: dom.window.HTMLElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })

  try {
    const { getPref, setPref } = await import('../src/preferences.ts')
    const { composerFontSize, readabilityStyleVars } = await import('../src/readabilityProfile.ts')
    const { ChatComposer } = await import('../src/shapes/ChatComposer.tsx')

    assert.equal(composerFontSize(false), 'var(--fleet-font-body, var(--fleet-base-font, 11px))')
    assert.equal(composerFontSize(true), 'max(16px, var(--fleet-font-body, var(--fleet-base-font, 11px)))')

    const originalProfiles = getPref('readability-profiles')
    try {
      setPref('readability-profiles', { default: { fontSize: 16 } })
      const vars = readabilityStyleVars() as Record<string, string>
      assert.equal(vars['--fleet-base-font'], '16px')

      const host = dom.window.document.getElementById('root')!
      const root = createRoot(host)
      await act(async () => {
        root.render(
          React.createElement(
            'div',
            { className: 'fleet-shape fleet-chat-shape', style: vars },
            React.createElement('div', { className: 'fleet-chat-input-underlay', 'aria-hidden': true }, 'hello'),
            React.createElement(ChatComposer, {
              sendTargets: ['fleet:a'],
              agentNames: { 'fleet:a': 'alpha' },
              onSend: () => true,
              style: { fontSize: composerFontSize(false) },
            }),
          ),
        )
      })

      const shapeEl = host.querySelector('.fleet-chat-shape') as HTMLElement
      const textarea = host.querySelector('textarea') as HTMLTextAreaElement
      const underlay = host.querySelector('.fleet-chat-input-underlay') as HTMLElement
      assert.ok(shapeEl && textarea && underlay, 'mounts chat shape, textarea, and underlay')

      assert.equal(shapeEl.style.getPropertyValue('--fleet-base-font'), '16px')
      assert.equal(textarea.style.fontSize, 'var(--fleet-font-body, var(--fleet-base-font, 11px))')
      assert.notEqual(textarea.style.fontSize, '11px')

      const shapeTokens = ruleDecls(fleetChatCss, '.fleet-shape')
      assert.equal(shapeTokens['--fleet-font-body'], 'var(--fleet-base-font, 11px)')

      const underlayDecls = ruleDecls(fleetChatCss, '.fleet-chat-shape .fleet-chat-input-underlay')
      const textareaDecls = ruleDecls(fleetChatCss, '.fleet-chat-shape textarea')
      const phoneUnderlayDecls = ruleDecls(fleetChatCss, 'body.phone-mode .fleet-chat-shape .fleet-chat-input-underlay')
      assert.equal(underlayDecls['font-size'], 'var(--fleet-font-body)')
      assert.equal(textareaDecls['font-size'], 'var(--fleet-font-body)')
      assert.equal(phoneUnderlayDecls['font-size'], 'max(16px, var(--fleet-font-body))')
      const phoneField = ruleDecls(fleetChatCss, 'body.phone-mode .fleet-shape textarea.tlda-composer-field')
      const phoneInner = ruleDecls(fleetChatCss, 'body.phone-mode .fleet-composer-line .fleet-composer-scale-inner')
      assert.equal(phoneField['font-size'], phoneUnderlayDecls['font-size'])
      // Sub-1 CSS `zoom` shrinks Safari's effective font size below 16px and
      // triggers iOS auto-zoom (#12653816). Keep the control at zoom: 1 and
      // scale the field + underlay wrapper via transform: scale() instead.
      assert.equal(phoneField.zoom, '1')
      assert.equal(phoneUnderlayDecls.zoom, '1')
      assert.equal(phoneInner.transform, 'scale(var(--composer-field-scale, 1))')
      assert.equal(phoneInner.width, 'calc(100% / var(--composer-field-scale, 1))')
      for (const fontSize of [8, 12, 14, 16, 19, 24]) {
        setPref('readability-profiles', { default: { fontSize } })
        const scale = Number((readabilityStyleVars() as Record<string, string>)['--fleet-composer-scale'])
        assert.equal(Math.max(16, fontSize) * scale, fontSize)
      }

      await act(async () => { root.unmount() })
    } finally {
      setPref('readability-profiles', originalProfiles)
    }
  } finally {
    globalThis.setInterval = interval
    globalThis.BroadcastChannel = Channel
    Object.assign(globalThis, prevGlobals)
    dom.window.close()
  }
})

test('tablet composer uses an unzoomed 16px focus floor and transform-scales the field+mirror wrapper to match chat text (#12653816)', () => {
  const coarse = '(pointer: coarse)'
  const field = ruleDecls(fleetChatCss, '.fleet-composer-line textarea.tlda-composer-field', coarse)
  const mirror = ruleDecls(fleetChatCss, '.fleet-composer-line .fleet-chat-input-underlay', coarse)
  const inner = ruleDecls(fleetChatCss, '.fleet-composer-line .fleet-composer-scale-inner', coarse)
  assert.equal(field['font-size'], 'max(16px, var(--fleet-font-body))')
  assert.equal(field.zoom, '1')
  assert.deepEqual(mirror, field)
  assert.equal(inner.transform, 'scale(var(--composer-field-scale, 1))')
  assert.equal(inner.width, 'calc(100% / var(--composer-field-scale, 1))')
  const line = ruleDecls(fleetChatCss, '.fleet-composer-line', coarse)
  assert.equal(line['--composer-field-scale'], 'var(--fleet-composer-scale, 1)')
  assert.match(ruleDecls(fleetChatCss, '.fleet-composer-line')['--composer-line-height'], /--composer-field-scale/)
  for (const group of ['.fleet-composer-gutter', '.fleet-voice-glyph']) {
    const icon = ruleDecls(fleetChatCss, `.fleet-composer-line ${group} svg`)
    assert.equal(icon.width, 'var(--fleet-font-body)')
    assert.equal(icon.height, icon.width)
  }
})

test('chat and inbox composers use composerFontSize instead of hardcoded 11px', () => {
  assert.doesNotMatch(chatShapeSource, /fontSize:\s*_isPhone\s*\?\s*16\s*:\s*11/)
  assert.doesNotMatch(chatShapeSource, /fontSize:\s*11\b/)
  assert.match(chatShapeSource, /<ChatComposer[\s\S]*?fontSize:\s*composerFontSize\(_isPhone\)/)
  assert.match(chatShapeSource, /fleet-terminal-hover-input[\s\S]*?fontSize:\s*composerFontSize\(_isPhone\)/)

  assert.doesNotMatch(inboxShapeSource, /fontSize:\s*11\b/)
  assert.match(inboxShapeSource, /COMPOSER_STYLE[\s\S]*?fontSize:\s*composerFontSize\(_isPhone\)/)
})

test('fleet-chat.css defines semantic font tokens derived from --fleet-base-font and drops legacy */11 multipliers', () => {
  const tokens = ruleDecls(fleetChatCss, '.fleet-shape')
  for (const name of [
    '--fleet-font-body',
    '--fleet-font-activity',
    '--fleet-font-heading',
    '--fleet-font-secondary',
    '--fleet-font-micro',
  ]) {
    assert.ok(tokens[name], `missing semantic font token ${name}`)
    assert.match(tokens[name], /--fleet-(base|activity)-font/, `${name} must derive from readability tokens`)
  }
  assert.doesNotMatch(
    fleetChatCss,
    /\*\s*0\.(?:545455|636364|681818|727273|818182|909091|981818)\b|\*\s*1\.(?:090909|181818|272727|454545|772727)\b/,
    'legacy 7/11..19.5/11 fractional multipliers must be replaced by semantic tokens',
  )
})
