/**
 * Offline-safe Markdown + KaTeX math renderer for Explorable TLDA Documentary.
 * Uses vendored `window.katex` (zero CDN, zero raw HTML injection).
 */

const SAFE_MACROS = {
  '\\R': '\\mathbb{R}',
  '\\E': '\\mathbb{E}',
  '\\P': '\\mathbb{P}',
  '\\N': '\\mathbb{N}',
  '\\Z': '\\mathbb{Z}',
  '\\C': '\\mathbb{C}',
  '\\ii': '\\mathrm{i}',
  '\\eps': '\\varepsilon',
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderTex(tex, displayMode = false) {
  const clean = String(tex ?? '').trim()
  if (!clean) return ''
  const katex = typeof window !== 'undefined' ? window.katex : null
  if (katex && typeof katex.renderToString === 'function') {
    try {
      return katex.renderToString(clean, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        macros: { ...SAFE_MACROS },
      })
    } catch {
      return `<code class="doc-math-fallback">${escapeHtml(clean)}</code>`
    }
  }
  return `<code class="doc-math-fallback">${escapeHtml(clean)}</code>`
}

function renderInlineFormatted(text) {
  // Extract inline code first so math/emphasis inside code stays literal
  const codeTokens = []
  let s = String(text ?? '').replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeTokens.push(`<code>${escapeHtml(code)}</code>`) - 1
    return `\u0000CODE${idx}\u0000`
  })

  // Extract display math ($$...$$ and \[...\]) then inline math ($...$)
  const mathTokens = []
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => {
    const idx = mathTokens.push(`<span class="doc-math-display">${renderTex(expr, true)}</span>`) - 1
    return `\u0000MATH${idx}\u0000`
  })
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) => {
    const idx = mathTokens.push(`<span class="doc-math-display">${renderTex(expr, true)}</span>`) - 1
    return `\u0000MATH${idx}\u0000`
  })
  s = s.replace(/(^|[^\\])\$([^\n$]+?)\$/g, (_, pre, expr) => {
    const idx = mathTokens.push(renderTex(expr, false)) - 1
    return `${pre}\u0000MATH${idx}\u0000`
  })

  s = escapeHtml(s)
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>')
  s = s.replace(/\n/g, '<br>')

  s = s.replace(/\u0000MATH(\d+)\u0000/g, (_, idx) => mathTokens[Number(idx)] || '')
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '')
  return s
}

export function renderRichText(markdown) {
  const raw = String(markdown ?? '').trim()
  if (!raw) return ''
  const paragraphs = raw.split(/\n{2,}/)
  return paragraphs
    .map(p => `<p>${renderInlineFormatted(p)}</p>`)
    .join('')
}

export function renderFormulaBlock(tex) {
  return `<div class="doc-formula-block">${renderTex(tex, true)}</div>`
}
