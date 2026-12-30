import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    return next(url, context)
  },
})

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:5176/' })
Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'test',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '',
    pages: 'store',
    basePath: '/',
  },
})
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
  DOMParser: dom.window.DOMParser,
})

const { parseDeckOutline, formatDeckOutlineMarkdown, formatEditableDeckOutline } = await import('../shared/deck-outline.mjs')
const { buildLibraryLinkHref, libraryLinkTarget, pickDefaultLibraryFile } = await import('../shared/library-link.mjs')
const { assertNoTeachingNotes } = await import('../shared/teaching-notes-strip.mjs')
const { fleetDeckLibraryProps } = await import('../shared/shapes/fleet-panel-schema.mjs')
const { stampCopiedDeckMaterial, formatProvenanceAttr } = await import('../src/deckLibraryCopy')
const { renderLibraryItemBodyHtml, sanitizeSvgMarkup } = await import('../src/deckOutlineRichText')
const { resolveLibraryAssetUrl } = await import('../src/deckOutlineSources')

test('library-link round-trips project/file/#id and rejects unsafe targets', () => {
  const href = buildLibraryLinkHref({ project: 'paper-a', file: 'scratch/library.md', itemId: 'alt-proof-1' })
  assert.equal(href, '/?project=paper-a&library=scratch%2Flibrary.md#alt-proof-1')
  assert.deepEqual(libraryLinkTarget(href, 'http://localhost:5176/'), {
    project: 'paper-a',
    file: 'scratch/library.md',
    itemId: 'alt-proof-1',
  })
  assert.equal(libraryLinkTarget('https://evil.test/?project=paper-a&library=library.md#x', 'http://localhost:5176/'), null)
  assert.equal(libraryLinkTarget('/?project=paper-a&library=../secret.md#x', 'http://localhost:5176/'), null)
  assert.equal(libraryLinkTarget('/?project=paper-a&library=main.tex#x', 'http://localhost:5176/'), null)
  assert.equal(libraryLinkTarget('/docs/paper-a/page.html?project=paper-a&library=library.md', 'http://localhost:5176/'), null)
})

test('pickDefaultLibraryFile keeps deck root unchanged and prefers sibling library markdown for papers', () => {
  assert.equal(pickDefaultLibraryFile(['library.md', 'decks/lec.qmd'], 'decks/lec.qmd', true), 'decks/lec.qmd')
  assert.equal(pickDefaultLibraryFile(['notes.md', 'scratch/my-library.md', 'paper.library.md'], '', false), 'paper.library.md')
  assert.equal(pickDefaultLibraryFile(['library.md', 'paper.library.md'], '', false), 'library.md')
  assert.equal(pickDefaultLibraryFile(['notes.md', 'scratch/session-library.md'], '', false), 'scratch/session-library.md')
  assert.equal(pickDefaultLibraryFile(['notes.md', 'README.md'], '', false), '')
})

test('deck-outline separates .library and .staged, preserves {#id}, and parses/inherits for= anchors', () => {
  const src = [
    '# Placed',
    '',
    '## Live Slide {#s-live}',
    '- Live bullet',
    '',
    '## Curated Alternative {#alt-proof .library for=thm:main}',
    '- Use Jensen inequality',
    '',
    '# Session Prep {.staged for=thm:aux}',
    '',
    '## Draft Simulation {#sim-check}',
    '```{r}',
    'x <- 1:5',
    '```',
  ].join('\n')

  const outline = parseDeckOutline({ source: src, sourceFile: 'decks/lec.qmd' })
  assert.equal(outline.stats.slideCount, 1)
  assert.equal(outline.stats.librarySlideCount, 1)
  assert.equal(outline.stats.stagedSlideCount, 1)

  const lib = outline.librarySlides[0]
  assert.equal(lib.id, 'alt-proof')
  assert.equal(lib.library, true)
  assert.equal(lib.staged, false)
  assert.equal(lib.offstage, true)
  assert.equal(lib.anchor, 'thm:main')

  const stg = outline.stagedSlides[0]
  assert.equal(stg.id, 'sim-check')
  assert.equal(stg.library, false)
  assert.equal(stg.staged, true)
  assert.equal(stg.offstage, true)
  assert.equal(stg.anchor, 'thm:aux')

  const formatted = formatDeckOutlineMarkdown(outline, { depth: 2, showIds: true })
  assert.match(formatted, /#alt-proof \.library for=thm:main/)
  assert.match(formatted, /#sim-check \.staged for=thm:aux/)

  const editable = formatEditableDeckOutline(src, { depth: 2 })
  assert.match(editable, /#alt-proof \.library for=thm:main/)
  assert.match(editable, /#session-prep \.staged for=thm:aux/)
  assert.match(editable, /## Draft Simulation \{#sim-check\}/)
})

test('stampCopiedDeckMaterial strips .staged and for= while stamping provenance', () => {
  const prov = formatProvenanceAttr('paper-lib', 'main-paper', 'abcdef123456')
  assert.equal(prov, 'from=paper-lib@abcdef1')
  const promoted = stampCopiedDeckMaterial(
    '## Alternative Proof {#alt-proof .staged for=thm:main}\n\nBy symmetry.',
    'slide',
    prov,
  )
  assert.equal(promoted, '## Alternative Proof {#alt-proof from=paper-lib@abcdef1}\n\nBy symmetry.\n')
  assert.doesNotMatch(promoted, /\.staged|\bfor=/)

  const promotedDiv = stampCopiedDeckMaterial(
    '::: {.staged for=thm:main}\nDraft argument.\n:::',
    'discussion',
    prov,
  )
  assert.equal(promotedDiv, '::: {from=paper-lib@abcdef1}\nDraft argument.\n:::\n')
})

test('assertNoTeachingNotes refuses unhidden .staged slides', () => {
  const html = '<html><body><div class="reveal"><div class="slides"><section id="s-stg" class="slide level2 staged"><h2>Staged</h2></section></div></div></body></html>'
  assert.throws(() => assertNoTeachingNotes(html, 'deck.html'), /unhidden \.staged slide section \(#s-stg\)/)
})

test('renderLibraryItemBodyHtml renders math, relative/uploaded images, sanitized inline SVG, code+result, and alternatives', () => {
  const raw = [
    'We evaluate $x^2 + 1$:',
    '',
    '$$\\int_0^1 x\\,dx = \\tfrac{1}{2}$$',
    '',
    '![Residual plot](figs/resid.svg)',
    '',
    '![Hand crop](/api/file?path=hand.png)',
    '',
    '<svg viewBox="0 0 10 10" onload="alert(1)"><script>evil()</script><circle cx="5" cy="5" r="4"/></svg>',
    '',
    '```{r}',
    '#| label: sim',
    'mean(c(1, 2, 3))',
    '```',
    '',
    '```',
    '[1] 2',
    '```',
    '',
    '::: {.alternative version="v2"}',
    'Try the direct coupling bound from [Lemma 2](/?project=paper&item=lem:comp), [(24) `eq:approx`](/?project=paper&item=eq:approx), or [bad](javascript:alert(1)).',
    ':::',
    '',
    '| A | B |',
    '|---|---|',
    '| 1 | 2 |',
  ].join('\n')

  const html = renderLibraryItemBodyHtml(raw, {
    highlightQuery: 'coupling',
    resolveAssetUrl: src => resolveLibraryAssetUrl(src, { project: 'paper', file: 'scratch/library.md' }),
  })
  assert.match(html, /class="katex"/)
  assert.match(html, /\/api\/projects\/paper\/source\/scratch%2Ffigs%2Fresid\.svg/)
  assert.match(html, /\/api\/file\?path=hand\.png/)
  assert.match(html, /<circle cx="5" cy="5" r="4"/)
  assert.doesNotMatch(html, /<script|onload=/i)
  assert.match(html, /class="fleet-deck-library-code"/)
  assert.match(html, /class="fleet-deck-library-code is-output"/)
  assert.match(html, /<mark class="deck-library-mark">coupling<\/mark>/)
  assert.match(html, /class="fleet-deck-library-table"/)
  assert.match(html, /<a class="fleet-deck-library-link" href="\/\?project=paper&amp;item=lem:comp">Lemma 2<\/a>/)
  assert.match(html, /<a class="fleet-deck-library-link" href="\/\?project=paper&amp;item=eq:approx">\(24\) <code>eq:approx<\/code><\/a>/)
  assert.doesNotMatch(html, /@@TLDAOUTLINETOK/)
  assert.doesNotMatch(html, /javascript:alert/i)

  assert.equal(sanitizeSvgMarkup('<svg><foreignObject>bad</foreignObject><path d="M0 0"/></svg>'), '<svg><path d="M0 0"/></svg>')
  assert.equal(resolveLibraryAssetUrl('../../etc/passwd', { project: 'paper', file: 'scratch/lib.md' }), null)
  assert.equal(resolveLibraryAssetUrl('javascript:alert(1)', { project: 'paper', file: 'lib.md' }), null)
})

test('fleetDeckLibraryProps keeps sourceFile optional and backward compatible', () => {
  assert.equal(typeof fleetDeckLibraryProps.sourceFile?.validate, 'function')
  assert.equal(fleetDeckLibraryProps.sourceFile.validate(undefined), undefined)
  assert.equal(fleetDeckLibraryProps.sourceFile.validate('scratch/library.md'), 'scratch/library.md')
})
