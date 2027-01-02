import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { buildNotebook } from '../build.mjs'
import {
  extractHeadingsFromDom,
  extractVisibleChunksFromDom,
  inspectHiddenEmbeddedContent,
  MISSING_SETUP_HINT,
  readQuartoEmbeddedSource,
  shouldLiftToStaticCanvas,
} from '../src/core/quarto-static-mixin.mjs'

registerHooks({
  load(url, context, next) {
    if (/\.(?:svg|png)(?:[?#]|$)/i.test(url)) return { format: 'module', source: 'export default "data:image/png;base64,"', shortCircuit: true }
    return next(url, context)
  },
})

function withDom(t, html, url = 'https://example.org/notes/chapter1.html') {
  const dom = new JSDOM(html, { url, pretendToBeVisual: true })
  const saved = {}
  const setGlobal = (key, value) => {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  setGlobal('window', dom.window)
  setGlobal('document', dom.window.document)
  setGlobal('location', dom.window.location)
  setGlobal('Element', dom.window.Element)
  setGlobal('HTMLElement', dom.window.HTMLElement)
  setGlobal('Node', dom.window.Node)
  setGlobal('Event', dom.window.Event)
  setGlobal('MouseEvent', dom.window.MouseEvent)
  setGlobal('KeyboardEvent', dom.window.KeyboardEvent)
  setGlobal('File', dom.window.File)
  setGlobal('FileReader', dom.window.FileReader)
  setGlobal('localStorage', dom.window.localStorage)
  setGlobal('getSelection', () => ({ isCollapsed: true, toString: () => '' }))
  setGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window))
  setGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  setGlobal('MutationObserver', dom.window.MutationObserver)
  setGlobal('requestAnimationFrame', cb => setTimeout(() => cb(Date.now()), 0))
  setGlobal('cancelAnimationFrame', id => clearTimeout(id))
  setGlobal('CSS', { escape: s => s })
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })

  t.after(() => {
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  })
  return dom
}

function makeFakeEditorModule(doc) {
  const makeEditor = (parent, initialText) => {
    let current = initialText
    const viewDom = doc.createElement('div')
    viewDom.className = 'cm-editor'
    viewDom.tabIndex = 0
    parent.append(viewDom)
    return {
      view: { dom: viewDom, hasFocus: true, coordsAtPos: () => ({ top: 0, bottom: 20 }) },
      get text() { return current },
      set text(v) { current = v },
      get caret() { return current.length },
      focus() { viewDom.focus() },
      insert(content) { current += content },
      follow(next) { current = next },
      destroy() { viewDom.remove() },
    }
  }
  return {
    setVim() {},
    createProseEditor: (parent, text) => makeEditor(parent, text),
    createCodeEditor: (parent, code) => makeEditor(parent, code),
  }
}

const PLAIN_QUARTO_HTML = `<!doctype html><html><head><title>Chapter 1</title></head><body>
<main id="quarto-document-content" class="content">
  <header id="title-block-header"><h1>Chapter 1</h1></header>
  <section id="sec-intro">
    <h2 id="intro">Introduction</h2>
    <p>Plain Quarto prose without keep-source.</p>
    <div id="cell-mean-calc" class="cell">
      <div class="sourceCode cell-code">
        <pre class="sourceCode r"><code class="sourceCode r"><span id="cb1-1"><a href="#cb1-1" aria-hidden="true"></a>x &lt;- c(1, 2, 3)</span>
<span id="cb1-2"><a href="#cb1-2" aria-hidden="true"></a>mean(x)</span></code></pre>
      </div>
      <div class="cell-output cell-output-stdout"><pre><code>[1] 2</code></pre></div>
    </div>
    <div class="cell">
      <div class="sourceCode cell-code">
        <pre class="sourceCode r"><code class="sourceCode r">mean(hidden_setup_var)</code></pre>
      </div>
    </div>
  </section>
</main>
<script src="https://tlda-app.github.io/notebook/1.js" data-manual-mount></script>
</body></html>`

const KEEP_SOURCE_QMD = `---
title: "Chapter 1"
format:
  html:
    keep-source: true
---

<!-- author todo: check variance wording -->

\`\`\`{r}
#| include: false
hidden_setup_var <- c(10, 20, 30)
\`\`\`

## Introduction

Plain Quarto prose with keep-source enabled.

\`\`\`{r}
#| label: mean-calc
mean(hidden_setup_var)
\`\`\`
`

function keepSourceQuartoHtml() {
  const escaped = KEEP_SOURCE_QMD.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<!doctype html><html><head><title>Chapter 1</title></head><body>
<main id="quarto-document-content" class="content">
  <header id="title-block-header"><h1>Chapter 1</h1></header>
  <section id="sec-intro">
    <h2 id="intro">Introduction</h2>
    <p>Plain Quarto prose with keep-source enabled.</p>
    <div id="cell-mean-calc" class="cell">
      <div class="sourceCode cell-code">
        <pre class="sourceCode r"><code class="sourceCode r">mean(hidden_setup_var)</code></pre>
      </div>
      <div class="cell-output cell-output-stdout"><pre><code>[1] 20</code></pre></div>
    </div>
  </section>
</main>
<div id="quarto-embedded-source-code-modal" class="modal">
  <div class="quarto-embedded-source-code">
    <div class="sourceCode"><pre class="sourceCode markdown"><code class="sourceCode markdown">${escaped}</code></pre></div>
  </div>
</div>
<script src="https://tlda-app.github.io/notebook/1.js" data-manual-mount></script>
</body></html>`
}

test('plain Quarto HTML WITHOUT keep-source: true extracts visible chunks, keeps zero layout shift, shows quiet Run, uses non-homework wording, and hints keep-source on missing setup', async t => {
  const dom = withDom(t, PLAIN_QUARTO_HTML)
  const main = dom.window.document.querySelector('#quarto-document-content')
  const { qmd, chunks } = extractVisibleChunksFromDom(main, { title: 'Chapter 1' })
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0].label, 'mean-calc')
  assert.equal(chunks[0].code, 'x <- c(1, 2, 3)\nmean(x)')
  assert.equal(chunks[1].code, 'mean(hidden_setup_var)')
  assert.match(qmd, /```\{r\}\n#\| label: mean-calc\nx <- c\(1, 2, 3\)\nmean\(x\)\n```/)

  const { startStaticMixin } = await import('../src/runtime/static-mixin.mjs')
  const script = dom.window.document.querySelector('script[data-manual-mount]')
  const result = await startStaticMixin({
    script,
    body: main,
    loadEditor: async () => makeFakeEditorModule(dom.window.document),
    adapterOptions: { indexedDbFactory: null, localStorageImpl: null },
  })
  assert.equal(result.mode, 'chunks-only')
  assert.equal(dom.window.document.documentElement.dataset.tldaNotebook, 'ready')

  // Zero layout shift: floating bar is outside main flow and hidden until interaction.
  const bar = result.notebook.bar
  assert.ok(bar.classList.contains('nb-floating-bar'), 'toolbar must float over the page')
  assert.equal(main.contains(bar), false, 'floating bar must not be inserted in-flow inside main content')
  assert.equal(bar.hidden, true, 'floating bar must stay hidden until a chunk is opened or run')

  // Quiet Run button on each chunk from the start.
  assert.ok(main.classList.contains('nb-quiet-run'))
  const runButtons = [...main.querySelectorAll('.nb-cell .nb-cell-bar [aria-label="Run"]')]
  assert.equal(runButtons.length, 2, 'each visible chunk should expose a quiet Run button from load')

  // Prose is read-only; chunks are unlocked; no Download .qmd menu item.
  const cellPieces = [...result.notebook.pieces.values()].filter(p => p.cell)
  assert.equal(cellPieces.length, 2)
  assert.equal(cellPieces.every(p => !p.locked), true)
  assert.equal(bar.querySelector('[aria-label="Download"]'), null, 'chunks-only mode must not offer .qmd download')

  // Non-homework wording on plot/table save buttons.
  const saveButtons = result.notebook.library.saveButtons('notebook', 'photo', 'data:image/png;base64,AA==')
  assert.doesNotMatch(saveButtons.textContent, /Put in answer/)
  assert.match(saveButtons.textContent, /Put on page/)
  assert.equal(saveButtons.querySelector('[aria-label="Put in answer"]'), null)
  assert.ok(saveButtons.querySelector('[aria-label="Put on page"]'))

  // Clicking a chunk opens it and reveals the floating overlay bar.
  cellPieces[0].element.querySelector('.nb-code').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(result.notebook.active, 'clicking a visible chunk opens its code editor')
  assert.equal(bar.hidden, false, 'floating bar appears once a chunk is opened')

  // Running a chunk whose hidden setup variable is missing shows the plain keep-source: true hint.
  result.notebook.engine.run = async () => [{ name: 'stderr', text: "Error: object 'hidden_setup_var' not found" }]
  runButtons[1].click()
  await new Promise(resolve => setTimeout(resolve, 30))
  const hint = cellPieces[1].element.querySelector('.nb-keep-source-hint')
  assert.ok(hint, 'missing setup variable should display keep-source: true hint')
  assert.equal(hint.textContent, MISSING_SETUP_HINT)
})

test('plain Quarto HTML WITH keep-source: true reads embedded source, warns once about hidden chunks/comments, edits prose, and downloads .qmd', async t => {
  const dom = withDom(t, keepSourceQuartoHtml())
  const embedded = readQuartoEmbeddedSource(dom.window.document)
  assert.ok(embedded)
  assert.equal(embedded.origin, 'quarto-keep-source')
  const hidden = inspectHiddenEmbeddedContent(embedded.source)
  assert.equal(hidden.hiddenChunks, 1)
  assert.equal(hidden.comments, 1)
  assert.equal(hidden.hasHidden, true)
  assert.match(hidden.warningMessage, /1 hidden code chunk and 1 comment/)
  assert.match(hidden.warningMessage, /Never use keep-source: true on homework with solutions/i)

  const infos = []
  const downloads = []
  const { startStaticMixin } = await import('../src/runtime/static-mixin.mjs')
  const main = dom.window.document.querySelector('#quarto-document-content')
  const script = dom.window.document.querySelector('script[data-manual-mount]')
  const result = await startStaticMixin({
    script,
    body: main,
    loadEditor: async () => makeFakeEditorModule(dom.window.document),
    consoleImpl: { info: m => infos.push(m), warn: () => {}, error: () => {} },
    adapterOptions: {
      indexedDbFactory: null,
      localStorageImpl: null,
      downloadImpl: (blob, filename) => downloads.push({ blob, filename }),
    },
  })
  assert.equal(result.mode, 'keep-source')
  assert.equal(infos.length, 1, 'console should log the hidden embedded source warning exactly once')
  assert.match(infos[0], /hidden code chunk/)
  assert.equal(result.notebook.bar.hidden, true, 'floating bar starts hidden before interaction')

  // Hidden setup chunk is parsed from embedded source.
  const hiddenSetup = [...result.notebook.pieces.values()].find(p => p.hidden && p.block.kind === 'cell')
  assert.ok(hiddenSetup, 'hidden setup chunk should be loaded from keep-source: true')
  assert.match(hiddenSetup.block.code, /hidden_setup_var/)

  // Prose paragraph is unlocked and clicking it opens the editor + reveals floating bar.
  const para = [...result.notebook.pieces.values()].find(p => p.block.kind === 'paragraph')
  assert.ok(para && !para.locked, 'prose paragraph should be editable with keep-source: true')
  para.element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(result.notebook.active)
  assert.equal(result.notebook.bar.hidden, false)

  // Download .qmd gives back the updated source.
  result.notebook.active.editor.insert(' Edited.')
  result.notebook.close()
  await result.notebook.adapter.downloadQmd(result.notebook.currentText())
  assert.equal(downloads.length, 1)
  assert.match(downloads[0].filename, /\.qmd$/)
  const downloadedText = await downloads[0].blob.text()
  assert.match(downloadedText, /Plain Quarto prose with keep-source enabled\. Edited\./)
})

test('inside tlda workspace iframe: never double-wraps, never lifts a second canvas, and defers when host notebook is active', async t => {
  const html = PLAIN_QUARTO_HTML.replace(
    'data-manual-mount></script>',
    'data-tldraw-key="tldraw-2026-demo" data-manual-mount></script>',
  )
  const dom = withDom(t, html, 'https://tlda.example/docs/ch1/ch1.html?_tldaShape=shape:1')
  const script = dom.window.document.querySelector('script[data-tldraw-key]')
  const decision = shouldLiftToStaticCanvas({ script, win: dom.window })
  assert.equal(decision.lift, false, 'must never lift onto a second canvas inside tlda')

  let canvasLoaded = false
  const { startStaticMixin } = await import('../src/runtime/static-mixin.mjs')
  const res = await startStaticMixin({
    script,
    body: dom.window.document.querySelector('#quarto-document-content'),
    loadEditor: async () => makeFakeEditorModule(dom.window.document),
    loadCanvas: async () => { canvasLoaded = true; return null },
  })
  assert.equal(canvasLoaded, false, 'canvas loader must never be invoked inside tlda')
  assert.equal(res.mode, 'in-tlda')
  assert.equal(dom.window.document.documentElement.classList.contains('nb-plain'), false, 'must not paint conflicting background inside tlda')
  assert.equal(res.notebook.adapter.capabilities.text, false)
  assert.equal(res.notebook.adapter.capabilities.keeps, false)

  // If tlda's own live host already claims the page, startStaticMixin defers completely.
  delete dom.window.document.documentElement.dataset.tldaNotebook
  dom.window.__tldaHostNotebook = true
  const deferred = await startStaticMixin({
    script,
    body: dom.window.document.querySelector('#quarto-document-content'),
    loadEditor: async () => makeFakeEditorModule(dom.window.document),
  })
  assert.equal(deferred, null)
})

test('data-tldraw-key lifts standalone page when licensed, falls back cleanly when unlicensed/omitted, and skips inside inner canvas iframe', async t => {
  // 1. Omitted key -> no lift.
  const domNoKey = withDom(t, PLAIN_QUARTO_HTML)
  assert.equal(shouldLiftToStaticCanvas({ script: domNoKey.window.document.querySelector('script'), win: domNoKey.window }).lift, false)

  // 2. Key present on standalone page -> lifts when licensed.
  const withKeyHtml = PLAIN_QUARTO_HTML.replace(
    'data-manual-mount></script>',
    'data-tldraw-key="tldraw-2026-valid" data-manual-mount></script>',
  )
  const domValid = withDom(t, withKeyHtml, 'https://author.github.io/book/ch1.html')
  const scriptValid = domValid.window.document.querySelector('script[data-tldraw-key]')
  const plan = shouldLiftToStaticCanvas({ script: scriptValid, win: domValid.window })
  assert.equal(plan.lift, true)
  assert.equal(plan.tldrawKey, 'tldraw-2026-valid')
  assert.equal(plan.canvasSrc, 'https://tlda-app.github.io/notebook/1-canvas.js')
  assert.equal(plan.canvasCss, 'https://tlda-app.github.io/notebook/1-canvas.css')

  const liftedCalls = []
  const { startStaticMixin } = await import('../src/runtime/static-mixin.mjs')
  const lifted = await startStaticMixin({
    script: scriptValid,
    body: domValid.window.document.querySelector('#quarto-document-content'),
    loadCanvas: async () => ({
      async mountStaticNotebookCanvas(opts) {
        liftedCalls.push(opts)
        return { unmount() {} }
      },
    }),
  })
  assert.equal(lifted.mode, 'canvas')
  assert.equal(domValid.window.document.documentElement.dataset.tldaNotebook, 'canvas')
  assert.equal(liftedCalls.length, 1)
  assert.equal(liftedCalls[0].tldrawKey, 'tldraw-2026-valid')
  assert.equal(liftedCalls[0].pageUrl, 'https://author.github.io/book/ch1.html?_tldaCanvasInner=1')
  assert.equal(liftedCalls[0].headings[0].title, 'Introduction')

  // 3. Key present but unlicensed (mountStaticNotebookCanvas returns null) -> falls back to plain interactive notebook.
  const domUnlicensed = withDom(t, withKeyHtml, 'https://author.github.io/book/ch1.html')
  const fallback = await startStaticMixin({
    script: domUnlicensed.window.document.querySelector('script[data-tldraw-key]'),
    body: domUnlicensed.window.document.querySelector('#quarto-document-content'),
    loadEditor: async () => makeFakeEditorModule(domUnlicensed.window.document),
    loadCanvas: async () => ({ async mountStaticNotebookCanvas() { return null } }),
    adapterOptions: { indexedDbFactory: null, localStorageImpl: null },
  })
  assert.equal(fallback.mode, 'chunks-only')
  assert.equal(domUnlicensed.window.document.documentElement.dataset.tldaNotebook, 'ready')

  // 4. Inside the canvas iframe (`?_tldaCanvasInner=1`), never lifts recursively.
  const domInner = withDom(t, withKeyHtml, 'https://author.github.io/book/ch1.html?_tldaCanvasInner=1')
  assert.equal(shouldLiftToStaticCanvas({ script: domInner.window.document.querySelector('script[data-tldraw-key]'), win: domInner.window }).lift, false)
  assert.equal(extractHeadingsFromDom(domInner.window.document.querySelector('#quarto-document-content')).length, 1)
})

test('buildNotebook target "static" produces notebook/1.js and 1-editor.js bundles', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-static-build-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const built = await buildNotebook({ outDir: dir, target: 'static' })
  assert.equal(built.length, 2)
  assert.equal(existsSync(join(dir, '1.js')), true)
  assert.equal(existsSync(join(dir, '1-editor.js')), true)
  assert.match(readFileSync(join(dir, '1.js'), 'utf8'), /TldaNotebook/)
  assert.match(readFileSync(join(dir, '1-editor.js'), 'utf8'), /TldaNotebookEditor/)
})
