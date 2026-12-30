import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { buildInlineKatexCss } from '../server/lib/katex-inline-css.mjs'

test('buildStandaloneHtml embeds KaTeX fonts, inlines local images, strips scripts, and preserves Mermaid SVGs', async () => {
  const dom = new JSDOM(`<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="tlda-markdown-source" content="%7B%22file%22%3A%22notes.md%22%7D">
  <title>Lecture Notes</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.css">
  <style>body { color: #222; }</style>
</head>
<body>
  <h1>Theorem 1</h1>
  <p>We have <span class="katex"><span class="katex-html">x^2</span></span> and <a href="texsync://file/notes.md:4" class="doc-link">ref</a>.</p>
  <span class="katex-display" data-tlda-fit-width="500"><span class="katex" style="font-size: 72.50%"><span class="katex-html">a + b = c</span></span></span>
  <img src="figs/plot.png" alt="plot">
  <div class="tlda-mermaid-placeholder">
    <template data-tlda-mermaid-source>graph TD; A-->B;</template>
    <svg id="mermaid-0"><g><text>A</text></g></svg>
  </div>
  <div class="task-doc-tools"><button>reset</button></div>
  <script>window.__tldaBridge = true</script>
</body>
</html>`, { url: 'https://tlda.example.test/docs/notes/index.html' })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'test',
      database: { http: 'https://tlda.example.test', ws: 'wss://tlda.example.test' },
      store: { http: 'https://tlda.example.test', ws: 'wss://tlda.example.test' },
      licenseKey: '',
    },
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
  })
  const { buildStandaloneHtml, standaloneFilename } = await import('../src/shapes/standaloneHtmlExport')

  const katexCss = buildInlineKatexCss()
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const html = await buildStandaloneHtml(dom.window.document, {
    katexCss,
    fetcher: (async (input: RequestInfo | URL) => {
      assert.equal(String(input), 'https://tlda.example.test/docs/notes/figs/plot.png')
      return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
    }) as typeof fetch,
  })

  assert.ok(html.startsWith('<!DOCTYPE html>'))
  assert.doesNotMatch(html, /<script\b/i, 'all scripts stripped')
  assert.doesNotMatch(html, /cdn\.jsdelivr\.net\/npm\/katex/i, 'external KaTeX CDN link removed')
  assert.doesNotMatch(html, /tlda-markdown-source/, 'internal source fingerprint removed')
  assert.doesNotMatch(html, /task-doc-tools/, 'transient task-doc controls removed')
  assert.doesNotMatch(html, /texsync:\/\//, 'internal texsync:// href removed')
  assert.doesNotMatch(html, /data-tlda-mermaid-source/, 'mermaid template removed')
  assert.match(html, /data-tlda-katex-inline/, 'inline KaTeX style embedded')
  assert.match(html, /data:font\/woff2;base64,/, 'KaTeX woff2 fonts embedded as base64')
  assert.match(html, /data:image\/png;base64,iVBORw0KGgo=/, 'local image inlined as data URI')
  assert.match(html, /<svg id="mermaid-0">/, 'rendered Mermaid SVG preserved')
  assert.match(html, /@media print/, 'print stylesheet included')
  assert.doesNotMatch(html, /data-theme="dark"/, 'dark theme stripped for clean paper export')
  assert.doesNotMatch(html, /data-tlda-fit-width/, 'screen fit width marker stripped from export')
  assert.doesNotMatch(html, /font-size:\s*72\.50%/, 'screen inline shrink font-size stripped from export')

  // Live iframe DOM was not mutated.
  assert.ok(dom.window.document.querySelector('script'), 'original document scripts untouched')
  assert.equal(dom.window.document.documentElement.getAttribute('data-theme'), 'dark')
  assert.equal(dom.window.document.querySelector('.katex-display')?.getAttribute('data-tlda-fit-width'), '500')

  // Filename derivation.
  assert.equal(standaloneFilename(['notes/lecture-1.md'], 'html'), 'lecture-1.html')
  assert.equal(standaloneFilename(['/docs/my-notes/index.html', 'My Notes'], 'html'), 'My-Notes.html')
  assert.equal(standaloneFilename(['/api/file?path=%2Ftmp%2F123-handout.md'], 'pdf'), '123-handout.pdf')
  dom.window.close()
})

test('buildStandaloneHtml collapses blank 360px min-height on unrendered iframe Mermaid placeholders', async () => {
  const dom = new JSDOM(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Mermaid Note</title></head>
<body>
  <div class="tlda-mermaid-placeholder" data-tlda-mermaid-id="mermaid-0" style="min-height:360px">
    <template data-tlda-mermaid-source>flowchart LR\n  A --> B</template>
  </div>
</body>
</html>`, { url: 'https://tlda.example.test/docs/notes/index.html' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
  })
  const { buildStandaloneHtml } = await import('../src/shapes/standaloneHtmlExport')
  const html = await buildStandaloneHtml(dom.window.document, { katexCss: '' })
  assert.doesNotMatch(html, /min-height:\s*360px/i, '360px blank reservation cleared')
  assert.doesNotMatch(html, /data-tlda-mermaid-source/, 'mermaid template removed')
  assert.match(html, /tlda-mermaid-fallback/, 'unrendered iframe placeholder carries readable fallback instead of blank void')
  assert.match(html, /A --&gt; B/, 'mermaid source preserved in fallback block')
  dom.window.close()
})
