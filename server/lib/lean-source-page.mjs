import { sourceLineLocation } from '../../shared/lean-line-reference.mjs'
import { leanTokens } from '../../shared/lean-highlight.mjs'
import { LEAN_NAME } from '../../shared/lean-identifiers.mjs'

function escapeText(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

// The caller supplies only the source already admitted by the upload or
// message-owner reader. A real fragment puts the cited line in view without JS.
// Without a line (a shared Lean file rather than a citation), the whole file
// is shown and nothing is marked. A cited line of any text file is shown the
// same way: the file, scrolled to that line, with the line marked.
export async function sendLeanSourcePage(res, file, { line, endLine }, read) {
  const whole = (line === undefined || line === '') && (endLine === undefined || endLine === '')
  if (whole && !/\.lean$/i.test(String(file))) return res.status(400).type('text').send('Expected a Lean file.')
  const ref = whole ? null : sourceLineLocation(String(file), line, endLine === undefined || endLine === '' ? null : endLine)
  if (!whole && !ref) return res.status(400).type('text').send('Expected a positive source line.')
  const text = await read()
  const lines = text.split(/\r?\n/)
  const finalNewline = text.endsWith('\n')
  if (finalNewline || !text) lines.pop()
  const headers = {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    'X-Content-Type-Options': 'nosniff',
  }
  if (whole) {
    const title = escapeText(String(file).split(/[\\/]/).pop())
    return res.set(headers).type('html').send(`<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{font:1rem/1.5 monospace}</style>
<header>${title}</header><pre>${escapeText(lines.join('\n'))}${finalNewline ? '\n' : ''}</pre>`)
  }
  const last = ref.endLine || ref.line
  if (last > lines.length) {
    return res.status(404).type('text').send(`${file} has ${lines.length} lines. The cited location ${line} is unavailable.`)
  }
  const before = lines.slice(0, ref.line - 1).join('\n')
  const cited = lines.slice(ref.line - 1, last).join('\n')
  const after = lines.slice(last).join('\n')
  const title = escapeText(`${file}:${line}${endLine ? '-' + endLine : ''}`)
  return res.set(headers).type('html').send(`<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{font:1rem/1.5 monospace}mark{scroll-margin-block:25vh}</style>
<header>${title}</header><pre>${escapeText(before)}${ref.line > 1 ? '\n' : ''}<mark id="L${ref.line}">${escapeText(cited)}</mark>${last < lines.length ? '\n' : ''}${escapeText(after)}${finalNewline ? '\n' : ''}</pre>`)
}

function escapeAttribute(text) {
  return escapeText(text).replaceAll('"', '&quot;')
}

// A Lean file filed as a project document is served at `/docs` like a
// Markdown document: rendered from the current source on each request,
// coloured by the official Lean grammar. Each line carries `id="L<n>"`, the
// fragment a cited Lean line already uses, and `data-source-line`, which the
// rendered-page Cmd-click reads to open the source editor at that line.
// How the app draws Lean code: flat, in the official grammar's colours.
export const LEAN_CODE_STYLE = "margin: 0; font: 0.8rem/1.55 'SF Mono', 'Fira Mono', monospace; white-space: pre; overflow-x: auto;"

// `links` maps an identifier's last component to a link id: the identifier
// is marked `data-lk` so the mapping table beside it can light it on hover.
// `identify(shown, full, line)` returns the attributes that mark an
// identifier on the excerpt's 0-based `line` as naming a project declaration
// (`full` is the name before namespace shortening), or null; a comment's
// words are never identifiers. With `identify.components`, a dotted name that
// names nothing as a whole (`μ.ε` in `(row n).μ.ε`) is read one component at
// a time, as Lean resolves a field access. With `identify.terms`, the key of
// the terms Lean elaborated in the excerpt, the code block names them as
// `data-lean-terms` for the reader's hover (src/leanTypeHover.ts).
function renderTokenContent(text, tooltips, links, identify, line) {
  if (!tooltips?.size && !links?.size && !identify || !text) return escapeText(text)
  // A notation symbol that is not a name (a postfix `(X)`, a mark-bearing
  // `μ̃`) is one token: cut out whole before the rest is read as names.
  const symbols = identify?.symbols
  if (symbols?.length) {
    let splitter = symbolSplitters.get(symbols)
    if (!splitter) symbolSplitters.set(symbols, splitter = new RegExp(`(${symbols.map(escapeRegExp).join('|')})`, 'u'))
    const pieces = text.split(splitter)
    if (pieces.length > 1) {
      return pieces.map((piece, idx) => {
        if (idx % 2 === 0) return piece ? renderNames(piece, tooltips, links, identify, line) : ''
        const def = identify(piece, piece, line)
        return def ? `<span class="lean-def"${def}>${escapeText(piece)}</span>` : escapeText(piece)
      }).join('')
    }
  }
  return renderNames(text, tooltips, links, identify, line)
}

const symbolSplitters = new WeakMap()
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function renderNames(text, tooltips, links, identify, line) {
  const parts = text.split(new RegExp(`(${LEAN_NAME})`, 'u'))
  return parts.map((part, idx) => {
    if (idx % 2 === 0) return escapeText(part)
    const link = links?.get(part.split('.').at(-1))
    const tip = tooltips?.get(part)
    const def = identify?.(part, tip || part, line) || null
    let inner = escapeText(part)
    if (!def && identify?.components && part.includes('.')) {
      inner = part.split(/(\.)/).map(piece => {
        const found = piece && piece !== '.' ? identify(piece, piece, line) : null
        return found ? `<span class="lean-def"${found}>${escapeText(piece)}</span>` : escapeText(piece)
      }).join('')
    }
    if (!link && !tip && !def) return inner
    // A declaration's card names it in full, so its token needs no title.
    const cls = [tip && !def ? 'lean-ns' : null, link ? 'lean-link' : null, def ? 'lean-def' : null].filter(Boolean).join(' ')
    return `<span class="${cls}"${link ? ` data-lk="${escapeAttribute(link)}"` : ''}${def || ''}${tip && !def ? ` title="${escapeAttribute(tip)}"` : ''}>${inner}</span>`
  }).join('')
}

function renderLeanLine(tokens, tooltips, links, identify, line) {
  const ranges = identify?.notations?.(line) || []
  let offset = 0, range = 0, html = ''
  for (const token of tokens) {
    const italic = token.fontStyle & 1 ? ';font-style:italic' : ''
    const colored = content => `<span style="color:${escapeAttribute(String(token.color || ''))}${italic}">${content}</span>`
    const tokenStart = offset
    const end = tokenStart + token.content.length
    const take = to => token.content.slice(offset - tokenStart, to - tokenStart)
    while (offset < end) {
      const notation = ranges[range]
      if (!notation || offset < notation.start) {
        const stop = Math.min(end, notation?.start ?? end)
        const piece = take(stop)
        // A comment's words are never names; a `\ref{label}` in it is the
        // paper item it names, as the reader's page shows it (identify.refs).
        html += colored(italic && identify?.refs && piece.includes('\\ref{')
          ? piece.split(/(\\ref\{[^{}]+\})/).map((part, i) => i % 2 ? identify.refs(part.slice(5, -1)) ?? escapeText(part) : renderTokenContent(part, tooltips, links, null, line)).join('')
          : renderTokenContent(piece, tooltips, links, italic ? null : identify, line))
        offset = stop
      } else {
        if (offset === notation.start) html += `<span class="lean-def"${notation.attrs}>`
        const stop = Math.min(end, notation.end)
        html += colored(escapeText(take(stop)))
        offset = stop
        if (offset === notation.end) { html += '</span>'; range++ }
      }
    }
  }
  return html
}

/** Lean source as coloured line spans. `anchors` gives each line its
 *  `id="L<n>"` and `data-source-line`, for a page that is the file itself.
 *  `dimLines` optionally marks boilerplate line indices (0-based) with class
 *  `lean-bp` and an optional hover tooltip (when a Map of index → title).
 *  `tooltips` optionally annotates shortened identifiers with full names on hover. */
export function leanLinesHtml(source, { anchors = true, dimLines = null, tooltips = null, links = null, identify = null } = {}) {
  const lines = leanTokens(source)
  if (source.endsWith('\n') || !source) lines.pop()
  return lines.map((tokens, index) => {
    const isDim = dimLines instanceof Map ? dimLines.has(index) : Boolean(dimLines?.has(index))
    const tip = dimLines instanceof Map ? dimLines.get(index) : null
    const cls = isDim ? 'line lean-bp' : 'line'
    const titleAttr = tip ? ` title="${escapeAttribute(tip)}"` : ''
    return `<span class="${cls}"${anchors ? ` id="L${index + 1}" data-source-line="${index + 1}"` : ''}${titleAttr}>${renderLeanLine(tokens, tooltips, links, identify, index)}</span>`
  }).join('\n')
}

/** A Lean excerpt inside another page (a Markdown section): the same drawing,
 *  with no box behind it whatever that page's own code style is. Pass
 *  `wrap: true` for narrow side-by-side columns so long lines wrap instead of
 *  clipping. */
export function leanCodeBlockHtml(source, { wrap = false, dimLines = null, tooltips = null, links = null, identify = null } = {}) {
  const style = wrap
    ? LEAN_CODE_STYLE.replace('white-space: pre; overflow-x: auto;', 'white-space: pre-wrap; overflow-wrap: anywhere;')
    : LEAN_CODE_STYLE
  const terms = identify?.terms ? ` data-lean-terms="${escapeAttribute(identify.terms)}"` : ''
  return `<pre style="${style} background: transparent; padding: 0;"${terms}><code class="language-lean">${leanLinesHtml(source, { anchors: false, dimLines, tooltips, links, identify })}</code></pre>`
}

export function renderLeanDocumentHtml({ source, title }) {
  const body = leanLinesHtml(source)
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeText(String(title))}</title>
  <style>
    html, body { background: transparent; }
    body { color: #222222; margin: 0; padding: 48px 40px 80px; }
    pre { ${LEAN_CODE_STYLE} }
    .line:target { background: rgba(255, 213, 79, 0.35); }
  </style>
</head>
<body data-tlda-lean>
<pre><code class="language-lean">${body}${source.endsWith('\n') ? '\n' : ''}</code></pre>
</body>
</html>`
}
