import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { renderMarkdownColumnHtml } from '../server/lib/build-markdown.mjs'
import { injectBridge } from '../server/lib/html-injector.mjs'

function extractInlineScripts(html) {
  const scripts = []
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi
  let match
  while ((match = re.exec(html)) !== null) {
    if (match[1].trim()) scripts.push(match[1])
  }
  return scripts
}

function buildInjectedMarkdownHtml() {
  const rawHtml = renderMarkdownColumnHtml({
    source: '# Pipeline\n\n```mermaid\nflowchart LR\n  Input --> Output\n```\n\nAfter diagram.\n',
    title: 'Pipeline',
  })
  return injectBridge(rawHtml)
}

test('standalone / view() top-level mode renders Mermaid SVG in-place and clears the 360px blank reservation', async () => {
  const html = buildInjectedMarkdownHtml()
  const scripts = extractInlineScripts(html)
  const dom = new JSDOM(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''), {
    url: 'https://tlda.example.test/docs/notes/index.html',
    runScripts: 'outside-only',
  })
  try {
    let initializedWith = null
    dom.window.requestAnimationFrame = cb => setTimeout(cb, 0)
    dom.window.ResizeObserver = class { observe() {} disconnect() {} }
    dom.window.mermaid = {
      initialize(cfg) { initializedWith = cfg },
      async render(id, source) {
        assert.equal(id, 'mermaid-0-svg')
        assert.match(source, /Input --> Output/)
        return { svg: `<svg id="${id}" viewBox="0 0 200 80"><g><text>Input</text></g></svg>` }
      },
    }

    const before = dom.window.document.querySelector('.tlda-mermaid-placeholder')
    assert.ok(before, 'placeholder emitted by renderMarkdownColumnHtml')
    assert.equal(before.style.minHeight, '360px')

    for (const code of scripts) dom.window.eval(code)
    await new Promise(resolve => setTimeout(resolve, 60))

    const after = dom.window.document.querySelector('.tlda-mermaid-placeholder')
    assert.equal(after.getAttribute('data-tlda-mermaid-rendered'), 'svg')
    assert.equal(after.style.minHeight, '', '360px blank reservation cleared once SVG renders')
    assert.ok(after.querySelector('svg#mermaid-0-svg'), 'Mermaid SVG inserted inside placeholder')
    assert.equal(initializedWith?.startOnLoad, false)
    assert.equal(initializedWith?.securityLevel, 'strict')
  } finally {
    dom.window.close()
  }
})

test('standalone top-level mode degrades cleanly to readable fallback code block when Mermaid bundle is unavailable', async () => {
  const html = buildInjectedMarkdownHtml()
  const scripts = extractInlineScripts(html)
  const dom = new JSDOM(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''), {
    url: 'https://tlda.example.test/docs/notes/index.html',
    runScripts: 'outside-only',
  })
  try {
    dom.window.requestAnimationFrame = cb => setTimeout(cb, 0)
    dom.window.ResizeObserver = class { observe() {} disconnect() {} }

    for (const code of scripts) dom.window.eval(code)
    await new Promise(resolve => setTimeout(resolve, 20))
    const injectedScript = dom.window.document.querySelector('script[src="/mermaid/mermaid.min.js"]')
    assert.ok(injectedScript, 'attempts to load local /mermaid/mermaid.min.js bundle')
    injectedScript.onerror(new dom.window.Event('error'))
    await new Promise(resolve => setTimeout(resolve, 30))

    const after = dom.window.document.querySelector('.tlda-mermaid-placeholder')
    assert.equal(after.getAttribute('data-tlda-mermaid-rendered'), 'fallback')
    assert.equal(after.style.minHeight, '', '360px blank reservation cleared on fallback')
    const fallback = after.querySelector('pre.tlda-mermaid-fallback')
    assert.ok(fallback, 'readable fallback block inserted')
    assert.match(fallback.textContent, /Input --> Output/)
  } finally {
    dom.window.close()
  }
})

test('app iframe mode keeps tlda-mermaid-diagrams parent postMessage without double-painting inline SVG', async () => {
  const html = buildInjectedMarkdownHtml()
  const scripts = extractInlineScripts(html)
  const dom = new JSDOM(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''), {
    url: 'https://tlda.example.test/docs/notes/index.html?_tldaShape=shape%3Apage1',
    runScripts: 'outside-only',
  })
  try {
    const posted = []
    const parentWindow = {
      postMessage(msg) { posted.push(msg) },
    }
    Object.defineProperty(dom.window, 'parent', { value: parentWindow, configurable: true })
    dom.window.requestAnimationFrame = cb => setTimeout(cb, 0)
    dom.window.ResizeObserver = class { observe() {} disconnect() {} }

    const placeholder = dom.window.document.querySelector('.tlda-mermaid-placeholder')
    placeholder.getBoundingClientRect = () => ({ x: 0, y: 80, width: 680, height: 360, top: 80, left: 0, right: 680, bottom: 440 })

    for (const code of scripts) dom.window.eval(code)
    await new Promise(resolve => setTimeout(resolve, 560))

    const mermaidMsgs = posted.filter(m => m && m.type === 'tlda-mermaid-diagrams')
    assert.ok(mermaidMsgs.length >= 1, 'posts tlda-mermaid-diagrams to parent tldraw host')
    assert.equal(mermaidMsgs[0].shapeId, 'shape:page1')
    assert.equal(mermaidMsgs[0].diagrams.length, 1)
    assert.equal(mermaidMsgs[0].diagrams[0].id, 'mermaid-0')
    assert.match(mermaidMsgs[0].diagrams[0].source, /Input --> Output/)
    assert.equal(placeholder.querySelector('svg'), null, 'iframe placeholder stays free of inline SVG so canvas shapes do not double-paint')
    assert.equal(placeholder.getAttribute('data-tlda-mermaid-rendered'), null)
  } finally {
    dom.window.close()
  }
})
