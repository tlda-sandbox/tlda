// Single-line static Quarto notebook mixin (`notebook/1.js`).
//
// Drop into any plain Quarto `format: html` document:
//   <script src="https://tlda-app.github.io/notebook/1.js"></script>
// Optional static tlda canvas lift (reusing PaperReader / src/document-pages/):
//   <script src="https://tlda-app.github.io/notebook/1.js" data-tldraw-key="..."></script>
//
// Author note: Quarto's `keep-source: true` embeds the full `.qmd` source
// (including comments and hidden setup chunks) in the HTML for anyone to read.
// Never use `keep-source: true` on homework with solutions.

import { isTldaWorkspaceIframe } from '../core/standalone-notebook.mjs'
import {
  extractHeadingsFromDom,
  extractVisibleChunksFromDom,
  inspectHiddenEmbeddedContent,
  readQuartoEmbeddedSource,
  shouldLiftToStaticCanvas,
} from '../core/quarto-static-mixin.mjs'
import { createLocalStandaloneAdapter } from './local-standalone-adapter.mjs'
import { findPageBody } from './page.mjs'
import { mountNotebook } from './notebook.mjs'

export {
  extractHeadingsFromDom,
  extractVisibleChunksFromDom,
  inspectHiddenEmbeddedContent,
  readQuartoEmbeddedSource,
  shouldLiftToStaticCanvas,
}

function findMixinScript(doc = document) {
  return doc.currentScript
    || doc.querySelector('script[data-tlda-notebook]')
    || doc.querySelector('script[data-tldraw-key]')
    || [...doc.scripts].find(script => /(?:^|\/)notebook\/\d+\.js(?:[?#]|$)/.test(script.src || ''))
    || null
}

function editorLoader(script) {
  let loading = null
  return () => loading ??= new Promise((resolve, reject) => {
    if (window.TldaNotebookEditor) { resolve(window.TldaNotebookEditor); return }
    const own = script?.src || document.baseURI
    const src = script?.dataset?.editorSrc
      ? new URL(script.dataset.editorSrc, document.baseURI).href
      : own.replace(/([^/?#]+)\.js(?=[?#]|$)/, '$1-editor.js')
    const tag = Object.assign(document.createElement('script'), { src })
    tag.addEventListener('load', () => resolve(window.TldaNotebookEditor), { once: true })
    tag.addEventListener('error', () => { loading = null; reject(new Error(`The editor did not load from ${src}.`)) }, { once: true })
    document.head.append(tag)
  })
}

function defaultCanvasLoader({ canvasSrc, canvasCss }) {
  if (window.TldaStaticNotebookCanvas) return Promise.resolve(window.TldaStaticNotebookCanvas)
  if (!canvasSrc) return Promise.resolve(null)
  if (canvasCss && !document.querySelector(`link[href="${canvasCss}"]`)) {
    document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: canvasCss }))
  }
  return new Promise((resolve, reject) => {
    const tag = Object.assign(document.createElement('script'), { src: canvasSrc })
    tag.addEventListener('load', () => resolve(window.TldaStaticNotebookCanvas || null), { once: true })
    tag.addEventListener('error', () => reject(new Error(`Static canvas did not load from ${canvasSrc}.`)), { once: true })
    document.head.append(tag)
  })
}

function innerPageUrl(href) {
  try {
    const url = new URL(href)
    url.searchParams.set('_tldaCanvasInner', '1')
    return url.href
  } catch {
    return href
  }
}

export async function startStaticMixin({
  script = findMixinScript(),
  body = findPageBody(),
  loadEditor = null,
  loadCanvas = null,
  adapterOptions = {},
  consoleImpl = console,
} = {}) {
  const root = document.documentElement
  if (root.dataset.tldaNotebook) return null
  if (script?.hasAttribute?.('data-manual-mount') && !loadEditor && !loadCanvas && !Object.keys(adapterOptions).length) {
    return null
  }

  // Inside tlda's own live canvas/workspace, never double-wrap or lift a second canvas,
  // and never inject conflicting page backgrounds or widths.
  const inTldaHost = isTldaWorkspaceIframe(window)
  if (inTldaHost && window.__tldaHostNotebook) return null

  // Optional static tldraw canvas lift when `data-tldraw-key` is present on a
  // standalone top-level page. Falls back cleanly to the plain Quarto notebook
  // when omitted, offline, or unlicensed.
  const canvasPlan = shouldLiftToStaticCanvas({ script, win: window })
  if (canvasPlan.lift) {
    root.dataset.tldaNotebook = 'lifting'
    try {
      if (!window.__TLDA_CONFIG__) {
        window.__TLDA_CONFIG__ = {
          name: 'static-notebook',
          database: { http: '', ws: '' },
          store: { http: '', ws: '' },
          licenseKey: canvasPlan.tldrawKey,
          pages: 'files',
          basePath: '/',
        }
      }
      const canvasModule = await (loadCanvas ? loadCanvas(canvasPlan) : defaultCanvasLoader(canvasPlan))
      if (canvasModule && typeof canvasModule.mountStaticNotebookCanvas === 'function') {
        const mounted = await canvasModule.mountStaticNotebookCanvas({
          tldrawKey: canvasPlan.tldrawKey,
          title: document.title || 'Notebook',
          pageUrl: innerPageUrl(location.href),
          headings: extractHeadingsFromDom(body),
        })
        if (mounted) {
          root.dataset.tldaNotebook = 'canvas'
          return { mode: 'canvas', canvas: mounted }
        }
      }
    } catch (error) {
      consoleImpl?.warn?.('[tlda notebook] Static canvas unavailable; continuing as plain Quarto notebook.', error)
    }
    delete root.dataset.tldaNotebook
  }

  root.dataset.tldaNotebook = 'starting'
  const embedded = readQuartoEmbeddedSource(document)
  const hasSource = Boolean(embedded?.source?.trim())
  let initialQmd = ''
  let chunksOnly = false

  if (hasSource) {
    initialQmd = embedded.source
    if (embedded.origin === 'quarto-keep-source') {
      const hidden = inspectHiddenEmbeddedContent(initialQmd)
      if (hidden.hasHidden) consoleImpl?.info?.(hidden.warningMessage)
    }
  } else {
    const extracted = extractVisibleChunksFromDom(body, { title: document.title || '' })
    if (!extracted.chunks.length) {
      root.dataset.tldaNotebook = 'ready'
      return { mode: 'readonly', notebook: null }
    }
    initialQmd = extracted.qmd
    chunksOnly = true
  }

  const adapter = createLocalStandaloneAdapter({
    notebookId: script?.dataset?.notebookId || '',
    qmdFilename: script?.dataset?.qmdFilename || embedded?.filename || '',
    initialQmd,
    documentTitle: document.title || '',
    editableScope: 'document',
    ...(inTldaHost ? { indexedDbFactory: null, localStorageImpl: null } : {}),
    ...adapterOptions,
  })

  if (inTldaHost) {
    Object.assign(adapter.capabilities, { text: false, keeps: false })
    adapter.downloadQmd = undefined
    adapter.downloadZip = undefined
  } else if (chunksOnly) {
    Object.assign(adapter.capabilities, { text: false })
    adapter.downloadQmd = undefined
    adapter.downloadZip = undefined
  }

  const notebook = await mountNotebook({
    adapter,
    loadEditor: loadEditor || editorLoader(script),
    body,
    lockedByDefault: false,
    phone: new URL(location.href).searchParams.has('phone'),
    floatingBar: !inTldaHost,
    quietRun: true,
    missingSetupHint: chunksOnly,
  })
  root.dataset.tldaNotebook = 'ready'
  window.tldaNotebook = notebook
  return {
    mode: inTldaHost ? 'in-tlda' : chunksOnly ? 'chunks-only' : 'keep-source',
    notebook,
  }
}

const run = () => {
  const script = findMixinScript()
  if (script?.hasAttribute?.('data-manual-mount')) return
  void startStaticMixin({ script }).catch(error => {
    document.documentElement.dataset.tldaNotebook = 'failed'
    console.error('The notebook did not start.', error)
  })
}
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true })
  else run()
}
