// Pure helpers for the single-line static Quarto notebook mixin (`notebook/1.js`).
// Zero imports from tlda app `src/` or `server/` so `packages/tlda-notebook`
// stays completely standalone.

import { parseBlocks, walkBlocks } from './blocks.mjs'
import { decodeEmbeddedQmdText, isTldaWorkspaceIframe } from './standalone-notebook.mjs'

export const MISSING_SETUP_HINT = 'This page wasn’t rendered with keep-source: true, so hidden setup code isn’t available here. Add keep-source: true to the document YAML to run hidden setup chunks.'

const SUPPORTED_CODE_LANGS = new Set(['r', 'webr', 'python', 'julia', 'bash', 'sh', 'sql', 'ojs', 'javascript', 'js'])

function readCodeLines(codeEl) {
  if (!codeEl) return ''
  // Quarto's pandoc highlighter wraps each source line in `<span id="cb1-1"><a href="#cb1-1"></a>code</span>`.
  const clone = codeEl.cloneNode(true)
  for (const drop of clone.querySelectorAll('button, .code-copy-button, .code-annotation-anchor')) drop.remove()
  const lineSpans = [...clone.children].filter(child => child.tagName === 'SPAN' && /^cb\d+-\d+$/.test(child.id || ''))
  if (lineSpans.length) {
    return lineSpans.map(span => {
      for (const a of span.querySelectorAll(':scope > a[aria-hidden="true"]')) a.remove()
      return span.textContent || ''
    }).join('\n')
  }
  return clone.textContent || ''
}

/**
 * Read embedded `.qmd` source from a Quarto HTML page when present.
 *
 * Supports both:
 * - tlda's own `<script type="application/x-quarto-qmd" data-tlda-notebook-source>`
 * - Quarto's built-in `keep-source: true` (`.quarto-embedded-source-code pre > code`)
 *
 * Note: `keep-source: true` puts the full `.qmd` source (including comments and
 * hidden chunks) into the HTML for anyone to read — never use it on homework
 * with solutions.
 */
export function readQuartoEmbeddedSource(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return null
  const scriptEl = doc.querySelector('script[type="application/x-quarto-qmd"][data-tlda-notebook-source]')
    || doc.querySelector('script[type="application/x-quarto-qmd"][data-hw-notebook-source]')
  if (scriptEl?.textContent?.trim()) {
    return {
      source: decodeEmbeddedQmdText(scriptEl.textContent),
      origin: 'tlda-script',
      filename: scriptEl.getAttribute('data-tlda-notebook-filename') || '',
    }
  }
  const modal = doc.querySelector('#quarto-embedded-source-code-modal .quarto-embedded-source-code pre > code')
    || doc.querySelector('.quarto-embedded-source-code pre > code')
    || doc.querySelector('.quarto-embedded-source-code code')
  if (modal) {
    const raw = readCodeLines(modal).replace(/\r\n/g, '\n')
    if (raw.trim()) {
      return {
        source: raw,
        origin: 'quarto-keep-source',
        filename: '',
      }
    }
  }
  return null
}

/**
 * Inspect embedded `.qmd` source for hidden comments or hidden code chunks
 * (such as `include: false` or `echo: false`) that are not visible on the
 * rendered page, so authors get a one-time console notice.
 */
export function inspectHiddenEmbeddedContent(source) {
  const blocks = [...walkBlocks(parseBlocks(String(source || '')).children)]
  let comments = 0
  let hiddenChunks = 0
  for (const block of blocks) {
    if (block.kind === 'comment') {
      comments += 1
    } else if (block.kind === 'cell') {
      const opts = Array.isArray(block.options) ? block.options.join('\n') : ''
      const hiddenOption = /^\s*#\|\s*(?:include|echo)\s*:\s*false\b/m.test(opts)
      const headerHidden = /\b(?:include|echo)\s*=\s*(?:false|FALSE|F)\b/.test(block.info || '')
      if (block.include === false || block.echo === false || hiddenOption || headerHidden) {
        hiddenChunks += 1
      }
    }
  }
  const hasHidden = comments > 0 || hiddenChunks > 0
  const parts = []
  if (hiddenChunks > 0) parts.push(`${hiddenChunks} hidden code ${hiddenChunks === 1 ? 'chunk' : 'chunks'}`)
  if (comments > 0) parts.push(`${comments} ${comments === 1 ? 'comment' : 'comments'}`)
  const warningMessage = hasHidden
    ? `[tlda notebook] Embedded Quarto source (keep-source: true) contains ${parts.join(' and ')} not shown on the page. Never use keep-source: true on homework with solutions.`
    : ''
  return { comments, hiddenChunks, hasHidden, warningMessage }
}

function detectChunkEngine(cellEl, codeContainer) {
  const candidates = [
    codeContainer?.querySelector('code'),
    codeContainer?.querySelector('pre'),
    codeContainer,
    cellEl,
  ].filter(Boolean)
  for (const node of candidates) {
    for (const cls of [...(node.classList || [])]) {
      const lower = cls.toLowerCase()
      if (SUPPORTED_CODE_LANGS.has(lower)) return lower === 'sh' ? 'bash' : lower === 'js' ? 'javascript' : lower
      const langMatch = /^language-([a-z0-9_-]+)$/.exec(lower)
      if (langMatch && SUPPORTED_CODE_LANGS.has(langMatch[1])) return langMatch[1]
    }
  }
  return 'r'
}

function cleanChunkLabel(cellEl) {
  const raw = cellEl.dataset?.label
    || cellEl.dataset?.tldaSavedCell
    || (cellEl.id && cellEl.id.startsWith('cell-') ? cellEl.id.slice(5) : '')
    || ''
  return raw.replace(/[\r\n]+/g, ' ').trim()
}

/**
 * Extract visible executable Quarto code chunks (`.cell`) from a plain
 * `format: html` page rendered WITHOUT `keep-source: true`, synthesizing a
 * chunks-only `.qmd` so `attachPage` binds each `.cell` directly in place.
 */
export function extractVisibleChunksFromDom(body, { title = '' } = {}) {
  if (!body) return { qmd: '', chunks: [] }
  const cells = [...body.querySelectorAll('.cell')].filter(cell => {
    if (cell.closest('.quarto-embedded-source-code, #quarto-embedded-source-code-modal, nav, template')) return false
    // Skip nested `.cell` wrappers if any.
    if (cell.parentElement?.closest('.cell')) return false
    return Boolean(cell.querySelector('.cell-code, div.sourceCode, pre.sourceCode'))
  })
  const chunks = []
  for (const cell of cells) {
    const codeNodes = [...cell.querySelectorAll('.cell-code, div.sourceCode')].filter(node =>
      !node.parentElement?.closest('.cell-code, div.sourceCode') && node.closest('.cell') === cell,
    )
    const parts = codeNodes.map(node => readCodeLines(node.querySelector('pre > code') || node.querySelector('code') || node).replace(/\r\n/g, '\n').replace(/\n+$/, ''))
    const code = parts.join('\n').replace(/^\n+|\n+$/g, '')
    if (!code.trim()) continue
    const engine = detectChunkEngine(cell, codeNodes[0] || cell)
    const label = cleanChunkLabel(cell)
    chunks.push({ element: cell, engine, label, code })
  }
  const safeTitle = String(title || 'Notebook').replace(/["\r\n]+/g, ' ').trim() || 'Notebook'
  const header = `---\ntitle: "${safeTitle}"\nformat: html\n---\n\n`
  const bodyChunks = chunks.map(({ engine, label, code }) => {
    const fenceLen = Math.max(3, ...code.split('\n').map(line => (/^\s*(`+)/.exec(line)?.[1].length || 0) + 1))
    const fence = '`'.repeat(fenceLen)
    const lines = [`${fence}{${engine}}`]
    if (label) lines.push(`#| label: ${label}`)
    lines.push(code, fence)
    return lines.join('\n')
  }).join('\n\n')
  return {
    qmd: bodyChunks ? `${header}${bodyChunks}\n` : header,
    chunks,
  }
}

/** Extract section headings from a rendered Quarto page for static canvas ToC. */
export function extractHeadingsFromDom(body) {
  if (!body) return []
  const headings = []
  for (const el of body.querySelectorAll('h1, h2, h3, h4')) {
    if (el.closest('#title-block-header, .quarto-title-block, .quarto-embedded-source-code, nav, .nb-ui')) continue
    const title = (el.textContent || '').replace(/\s+/g, ' ').trim()
    if (!title) continue
    const levelNum = Number(el.tagName[1]) || 2
    const level = levelNum <= 1 ? 'part' : levelNum === 2 ? 'section' : 'subsection'
    const id = el.id || el.closest('section[id]')?.id || ''
    const top = typeof el.getBoundingClientRect === 'function' ? Math.max(0, Math.round(el.getBoundingClientRect().top)) : 0
    headings.push({ title, level, id, page: 1, y: top })
  }
  return headings
}

/**
 * Decide whether the static mixin script should lift a standalone Quarto page
 * onto the optional static tldraw canvas (`data-tldraw-key="..."`).
 *
 * Never lifts inside an iframe, inside tlda's own live host, inside the canvas
 * iframe itself (`_tldaCanvasInner=1`), or when `?plain=1` is requested.
 */
export function shouldLiftToStaticCanvas({ script = null, win = typeof window !== 'undefined' ? window : null } = {}) {
  const tldrawKey = String(script?.dataset?.tldrawKey || '').trim()
  if (!tldrawKey || !win) return { lift: false, tldrawKey: '', reason: 'no-key', canvasSrc: '', canvasCss: '' }
  let inIframe = false
  try { inIframe = Boolean(win.parent && win.parent !== win) } catch { inIframe = true }
  if (inIframe || isTldaWorkspaceIframe(win)) {
    return { lift: false, tldrawKey, reason: 'nested', canvasSrc: '', canvasCss: '' }
  }
  let params
  try { params = new URLSearchParams(win.location?.search || '') } catch { params = new URLSearchParams() }
  if (params.has('_tldaCanvasInner') || params.has('_tldaShape') || params.get('plain') === '1') {
    return { lift: false, tldrawKey, reason: 'inner-or-plain', canvasSrc: '', canvasCss: '' }
  }
  const own = script?.src || win.document?.baseURI || ''
  const canvasSrc = script?.dataset?.canvasSrc
    ? new URL(script.dataset.canvasSrc, win.document?.baseURI || own).href
    : own ? own.replace(/([^/?#]+)\.js(?=[?#]|$)/, '$1-canvas.js') : ''
  const canvasCss = script?.dataset?.canvasCss
    ? new URL(script.dataset.canvasCss, win.document?.baseURI || own).href
    : own ? own.replace(/([^/?#]+)\.js(?=[?#]|$)/, '$1-canvas.css') : ''
  return { lift: true, tldrawKey, reason: 'standalone-key', canvasSrc, canvasCss }
}
