import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { injectSlidesBridge } from './html-injector.mjs'

test('thumbnail raster uses exact pixel width and carries source regions from the captured geometry', async () => {
  const source = readFileSync(new URL('./html-injector.mjs', import.meta.url), 'utf8')
  const functions = source.slice(source.indexOf('  function tldaRasterSourceBoxes('), source.indexOf('  // ---- canvas marks over the slides'))
  const dom = new JSDOM('<!doctype html><div class="reveal"><div class="slides"><section id="s" data-source-file="decks/lesson.qmd"><p data-source-line="12" data-source-end-line="14">Content</p></section></div></div>')
  const { document } = dom.window
  const slide = document.getElementById('s')
  const paragraph = slide.querySelector('p')
  for (const [key, value] of Object.entries({ offsetWidth: 1290, scrollWidth: 1290, offsetHeight: 1000, scrollHeight: 1000 })) Object.defineProperty(slide, key, { value })
  slide.getBoundingClientRect = () => ({ x: 50, y: 40, left: 50, top: 40, right: 695, bottom: 540, width: 645, height: 500 })
  paragraph.getBoundingClientRect = () => ({ left: 65, top: 60, right: 165, bottom: 100, width: 100, height: 40 })
  const create = document.createElement.bind(document)
  document.createElement = name => name === 'canvas' ? { width: 0, height: 0,
    getContext: () => ({ fillRect() {}, drawImage() {} }), toDataURL: () => 'data:image/png;base64,cGl4ZWxz' } : create(name)
  const context = { document, window: { Reveal: { getCurrentSlide: () => slide } },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), XMLSerializer: dom.window.XMLSerializer,
    tldaRasterCss: async () => '', tldaReadSlideMarks: () => [],
    Image: class { set src(_) { queueMicrotask(() => this.onload()) } } }
  vm.createContext(context)
  vm.runInContext(functions, context)
  try {
    const raster = await context.tldaRasterizeCurrentSlide({ pixelWidth: 600, sourceBoxes: true })
    assert.equal(raster.clip.width, 600)
    assert.equal(raster.clip.height, Math.ceil(1000 * 600 / 1290))
    assert.equal(raster.sourceBoxes.length, 1)
    const box = raster.sourceBoxes[0]
    assert.equal(box.file, 'decks/lesson.qmd')
    assert.equal(box.line, 12)
    assert.equal(box.endLine, 14)
    assert.equal(box.left, 30 / 1290)
    assert.equal(box.top, 40 / 1000)
    assert.equal(box.width, 200 / 1290)
    assert.ok(Math.abs(box.height - 80 / 1000) < 1e-12)
    const legacy = await context.tldaRasterizeCurrentSlide({ viewportW: 700, dsf: 1 })
    assert.equal(legacy.clip.width, 645, 'existing capture geometry stays unchanged')
    assert.equal(legacy.sourceBoxes.length, 0, 'source measurement is opt-in')
  } finally { dom.window.close() }
})

test('raster capture rejects dark viewer ground behind dark slide ink and falls back to deck --r-background-color or white', async () => {
  // Read from the ACTUAL injected script (not raw template source) so regex
  // escaping inside template literals is exercised exactly as browsers run it.
  const injected = injectSlidesBridge('<!doctype html><html><body></body></html>', 'p', 's.html')
  const functions = injected.slice(injected.indexOf('  function tldaRasterSourceBoxes('), injected.indexOf('  // ---- canvas marks over the slides'))
  assert.ok(functions.includes('function tldaResolveRasterGround'), 'injected slides bridge carries tldaResolveRasterGround')
  // Syntax-check the full injected script block too.
  const scriptMatches = [...injected.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)]
  for (const [, body] of scriptMatches) {
    if (body.trim()) new vm.Script(body)
  }
  const runCase = async ({ rBg, ink, ground }) => {
    const dom = new JSDOM(
      `<!doctype html><html style="${rBg ? `--r-background-color: ${rBg};` : ''}"><body style="color: ${ink}"><div class="reveal"><div class="slides"><section id="s" style="color: ${ink}"><p>Hello</p></section></div></div></body></html>`,
    )
    const { document } = dom.window
    const slide = document.getElementById('s')
    for (const [key, value] of Object.entries({ offsetWidth: 1290, scrollWidth: 1290, offsetHeight: 1000, scrollHeight: 1000 })) Object.defineProperty(slide, key, { value })
    const fillStyles = []
    const create = document.createElement.bind(document)
    document.createElement = name => name === 'canvas' ? { width: 0, height: 0,
      getContext: () => ({ set fillStyle(v) { fillStyles.push(v) }, fillRect() {}, drawImage() {} }),
      toDataURL: () => 'data:image/png;base64,cGl4ZWxz' } : create(name)
    let capturedSvg = ''
    const context = { document, window: { Reveal: { getCurrentSlide: () => slide } },
      getComputedStyle: dom.window.getComputedStyle.bind(dom.window), XMLSerializer: dom.window.XMLSerializer,
      tldaRasterCss: async () => '', tldaReadSlideMarks: () => [],
      Image: class { set src(u) { capturedSvg = decodeURIComponent(u); queueMicrotask(() => this.onload()) } } }
    vm.createContext(context)
    vm.runInContext(functions, context)
    try {
      const res = await context.tldaRasterizeCurrentSlide({ viewportW: 1400, dsf: 1, ground })
      return { ground: res.ground, fillStyles, capturedSvg }
    } finally { dom.window.close() }
  }

  // Reproduces chat#11204079 / #11203912: Fog Dark rgb(26, 32, 36) behind rgb(19, 21, 22) ink
  // on a deck declaring --r-background-color: rgb(237, 242, 245).
  const fogDarkOnLightDeck = await runCase({
    rBg: 'rgb(237, 242, 245)',
    ink: 'rgb(19, 21, 22)',
    ground: 'rgb(26, 32, 36)',
  })
  assert.equal(fogDarkOnLightDeck.ground, 'rgb(237, 242, 245)')
  assert.deepEqual(fogDarkOnLightDeck.fillStyles, ['rgb(237, 242, 245)'])
  assert.match(fogDarkOnLightDeck.capturedSvg, /fill="rgb\(237, 242, 245\)"/)

  // Without --r-background-color, dark-on-dark falls back to white.
  const noThemeVar = await runCase({
    rBg: '',
    ink: 'rgb(19, 21, 22)',
    ground: '#1a2024',
  })
  assert.equal(noThemeVar.ground, '#ffffff')

  // Light viewer canvas (Fog Light #d2dfe3) keeps readable contrast and is preserved.
  const fogLight = await runCase({
    rBg: 'rgb(237, 242, 245)',
    ink: 'rgb(19, 21, 22)',
    ground: 'rgb(210, 223, 227)',
  })
  assert.equal(fogLight.ground, 'rgb(210, 223, 227)')

  // Dark-authored deck (white ink on #191919) preserves a dark ground and rejects white ground.
  const darkAuthored = await runCase({
    rBg: '#191919',
    ink: 'rgb(255, 255, 255)',
    ground: 'rgb(26, 32, 36)',
  })
  assert.equal(darkAuthored.ground, 'rgb(26, 32, 36)')
  const darkAuthoredOnWhite = await runCase({
    rBg: '#191919',
    ink: 'rgb(255, 255, 255)',
    ground: '#ffffff',
  })
  assert.equal(darkAuthoredOnWhite.ground, '#191919')
})

test('viewerGround omits dark viewer canvas colors and document-view-capture pins light colorScheme', () => {
  const linearizeSrc = readFileSync(new URL('../../src/linearizeDeckExport.ts', import.meta.url), 'utf8')
  const fnStart = linearizeSrc.indexOf('export function viewerGround()')
  assert.notEqual(fnStart, -1)
  const fnBody = linearizeSrc.slice(fnStart, linearizeSrc.indexOf('\n}\n', fnStart) + 3)
    .replace('export function viewerGround(): string | undefined', 'function viewerGround()')
  const runGround = html => {
    const dom = new JSDOM(html)
    try {
      const ctx = { document: dom.window.document, getComputedStyle: dom.window.getComputedStyle.bind(dom.window) }
      vm.createContext(ctx)
      vm.runInContext(fnBody, ctx)
      return ctx.viewerGround()
    } finally { dom.window.close() }
  }
  assert.equal(
    runGround('<!doctype html><html data-theme="dark"><body><div class="tl-background" style="background-color: rgb(26, 32, 36)"></div></body></html>'),
    undefined,
    'Fog Dark viewer canvas must not ground un-inverted capture clones',
  )
  assert.equal(
    runGround('<!doctype html><html><body><div class="tl-theme__dark"><div class="tl-background" style="background-color: rgb(15, 15, 26)"></div></div></body></html>'),
    undefined,
    'tldraw dark theme canvas must not ground un-inverted capture clones',
  )
  assert.equal(
    runGround('<!doctype html><html data-theme="light"><body><div class="tl-background" style="background-color: rgb(210, 223, 227)"></div></body></html>'),
    'rgb(210, 223, 227)',
    'light viewer canvas still grounds captures',
  )

  const docViewCaptureSrc = readFileSync(new URL('../../cli/lib/document-view-capture.mjs', import.meta.url), 'utf8')
  assert.match(docViewCaptureSrc, /newContext\(\{[^\n]*colorScheme:\s*'light'/)
})
