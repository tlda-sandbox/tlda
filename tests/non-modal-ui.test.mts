/**
 * Non-modal floating UI invariants:
 * - Zero blocking `<dialog showModal()>` calls in `src/`.
 * - `TexOutlineView` opens right-of-center on desktop, hides empty Scope, keeps
 *   the mounted outline visible during Scope/Depth refresh (no loading flash),
 *   and confirms unsaved edits inline without calling `window.confirm`.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'

const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listSourceFiles(full))
    else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(entry.name)) out.push(full)
  }
  return out
}

test('no file in src/ invokes blocking dialog.showModal()', () => {
  const hits: string[] = []
  for (const file of listSourceFiles(SRC_DIR)) {
    const content = readFileSync(file, 'utf8')
    if (/\.showModal\s*\(/.test(content)) hits.push(file)
  }
  assert.deepEqual(hits, [], `blocking showModal() found in: ${hits.join(', ')}`)
})

test('TexOutlineView keeps snapshot visible during refresh, hides empty Scope, and confirms discard inline', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './TexOutlineView.css' || specifier === 'katex/dist/katex.min.css') {
        return { url: 'data:text/javascript,', shortCircuit: true }
      }
      if (specifier === './TexOutlineEdit') {
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(
            `export function TexOutlineEdit({ draft, onChange, readOnly, reading }) {
               return globalThis.React.createElement('textarea', {
                 className: 'tex-outline-editor',
                 'aria-label': 'Mock outline editor',
                 'data-reading': String(Boolean(reading)),
                 value: draft,
                 readOnly,
                 onChange: e => onChange(e.target.value),
               })
             }`,
          ),
        }
      }
      return next(specifier, context)
    },
  })

  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true })
  Object.defineProperty(dom.window, 'innerHeight', { value: 820, configurable: true })
  const before = Object.getOwnPropertyDescriptors(globalThis)
  let nextDepthResolver: PromiseWithResolvers<Response> | null = null
  const makeSnapshot = (body: string, sections: Array<{ value: string; title: string; rank: number }> = []) => ({
    body,
    source: body,
    spans: {},
    sections,
    meta: { file: 'notes.tex', expectedRevision: 'rev1', lock: 'moves' },
    readOnly: false,
  })
  let requestCount = 0
  const fakeFetch = async (url: string) => {
    if (url.includes('/macros')) return Response.json({ macros: {} })
    requestCount++
    if (requestCount === 1) return Response.json(makeSnapshot('# Intro {#h1}\n- Line one {#p1}'))
    if (url.includes('depth=4')) {
      nextDepthResolver = Promise.withResolvers<Response>()
      return nextDepthResolver.promise
    }
    return Response.json(makeSnapshot('# Intro {#h1}\n- Updated {#p1}', [{ value: 'intro', title: 'Intro', rank: 1 }]))
  }
  dom.window.confirm = () => { throw new Error('window.confirm must never be called') }

  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: fakeFetch,
  })

  t.after(() => {
    hooks.deregister()
    dom.window.close()
    for (const key of ['React', 'window', 'document', 'Element', 'HTMLElement', 'Event', 'KeyboardEvent', 'IS_REACT_ACT_ENVIRONMENT', 'fetch']) {
      if (before[key]) Object.defineProperty(globalThis, key, before[key])
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const { openTexOutline } = await import('../src/TexOutlineView.tsx')
  await act(async () => {
    openTexOutline({ endpoint: '/api/projects/demo/tex-outline', file: 'notes.tex', editedBy: 'tester' })
  })
  const panel = dom.window.document.querySelector<HTMLElement>('.tex-outline-panel')
  assert.ok(panel, 'floating outline panel mounted')
  assert.equal(dom.window.document.querySelector('dialog'), null, 'must not render a <dialog>')
  const left = Number.parseFloat(panel.style.left)
  assert.ok(left >= 500, `desktop outline opens right-of-center away from left-margin chat (got left=${left})`)
  assert.equal(panel.querySelector('select[aria-label="Scope"]'), null, 'Scope select hidden when file has no sections')

  // Switching Depth keeps the mounted editor visible while fetching (no loading placeholder flash).
  const depthSelect = panel.querySelector<HTMLSelectElement>('select[aria-label="Depth"]')!
  await act(async () => {
    depthSelect.value = '4'
    depthSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  assert.equal(panel.dataset.refreshing, 'true')
  assert.ok(panel.querySelector('.tex-outline-editor'), 'previous editor stays mounted during refresh')
  assert.doesNotMatch(panel.textContent ?? '', /Loading outline…/)

  await act(async () => {
    nextDepthResolver!.resolve(Response.json(makeSnapshot('# Intro {#h1}\n- Sentence {#s1}', [{ value: 'intro', title: 'Intro', rank: 1 }])))
  })
  assert.equal(panel.dataset.refreshing, undefined)
  assert.ok(panel.querySelector('select[aria-label="Scope"]'), 'Scope select appears once sections exist')

  // Editable .tex opens read-first (no edit footer yet) until Edit is clicked.
  const editor = panel.querySelector<HTMLTextAreaElement>('.tex-outline-editor')!
  assert.equal(editor.readOnly, true, '.tex outline opens in read mode by default')
  assert.equal(panel.querySelector('footer'), null, 'read mode hides edit footer')
  await act(async () => {
    const editBtn = [...panel.querySelectorAll('header button')].find(b => b.textContent === 'Edit')!
    editBtn.click()
  })
  assert.equal(editor.readOnly, false, 'Edit button enters edit mode')
  assert.ok(panel.querySelector('footer'), 'Edit mode shows edit footer')

  // Dirty close triggers inline footer confirmation instead of window.confirm.
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(editor, '# Intro {#h1}\n- Edited sentence {#s1}')
    editor.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  await act(async () => {
    panel.querySelector<HTMLButtonElement>('button[aria-label="Close outline"]')!.click()
  })
  assert.ok(dom.window.document.querySelector('.tex-outline-panel'), 'panel stays open awaiting inline confirm')
  assert.match(panel.querySelector('.tex-outline-confirm')?.textContent ?? '', /Discard unsaved outline edits\?/)

  // Keep preserves the draft and dismisses the inline prompt.
  await act(async () => {
    const keepBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Keep')!
    keepBtn.click()
  })
  assert.equal(panel.querySelector('.tex-outline-confirm'), null)
  assert.ok(dom.window.document.querySelector('.tex-outline-panel'))

  // Close again and confirm Discard closes cleanly.
  await act(async () => {
    panel.querySelector<HTMLButtonElement>('button[aria-label="Close outline"]')!.click()
  })
  await act(async () => {
    const discardBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Discard')!
    discardBtn.click()
  })
  assert.equal(dom.window.document.querySelector('.tex-outline-panel'), null, 'Discard closed the floating outline panel')
})
