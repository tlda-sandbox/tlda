import katex, { type KatexOptions } from 'katex'
import 'katex/dist/katex.min.css'

export type KatexMacroMap = NonNullable<KatexOptions['macros']>
export type OutlineRichHtml = { __html: string }

// Kept by a component's useMemo for one source/macro/query scope. React compares
// this prop by identity; a fresh object resets innerHTML even for the same text.
export function createOutlineRichHtmlRenderer(macros: KatexMacroMap, highlightQuery?: string) {
  const rendered = new Map<string, OutlineRichHtml>()
  return (text: string): OutlineRichHtml => {
    let html = rendered.get(text)
    if (!html) {
      html = { __html: renderOutlineRichHtml(text, macros, highlightQuery) }
      rendered.set(text, html)
    }
    return html
  }
}

interface KatexMacroExpander {
  consumeArgs(numArgs: number): unknown[][]
  pushTokens(tokens: unknown[]): void
}

export const FALLBACK_TIP_MACROS: KatexMacroMap = {
  '\\texttip': ctx => {
    const expander = ctx as KatexMacroExpander
    const args = expander.consumeArgs(2)
    expander.pushTokens(args[0])
    return ''
  },
  '\\mathtip': ctx => {
    const expander = ctx as KatexMacroExpander
    const args = expander.consumeArgs(2)
    expander.pushTokens(args[0])
    return ''
  },
  '\\class': ctx => {
    const expander = ctx as KatexMacroExpander
    const args = expander.consumeArgs(2)
    expander.pushTokens(args[1])
    return ''
  },
}

export function extractQmdMacros(tex: string): Record<string, string> {
  const out: Record<string, string> = {}
  const newcommandRe = /\\newcommand\{\\(\w+)\}(?:\[(\d+)\])?\{/g
  let match: RegExpExecArray | null
  while ((match = newcommandRe.exec(tex)) !== null) {
    const name = match[1]
    const argCount = match[2] ? Number(match[2]) : 0
    const start = newcommandRe.lastIndex
    let end = start
    let depth = 1
    while (end < tex.length && depth > 0) {
      if (tex[end] === '\\') {
        end += 2
        continue
      }
      if (tex[end] === '{') depth++
      if (tex[end] === '}') depth--
      end++
    }
    if (depth !== 0) continue
    let body = tex.slice(start, end - 1)
    if (argCount > 0) {
      body = body
        .replace(/#(?!#)(.)/g, (full, next: string) => {
          const paramIdx = Number(next)
          return Number.isInteger(paramIdx) && paramIdx >= 1 && paramIdx <= argCount
            ? full
            : `##${next}`
        })
        .replace(/\\hashmark(?![A-Za-z])/g, '##')
    } else {
      body = body.replace(/\\hashmark(?![A-Za-z])/g, '#')
    }
    if (name !== 'hashmark') {
      out[`\\${name}`] = body
    }
    newcommandRe.lastIndex = end
  }
  const opRe = /\\DeclareMathOperator(\*?)\{\\(\w+)\}\{([^}]+)\}/g
  while ((match = opRe.exec(tex)) !== null) {
    out[`\\${match[2]}`] = match[1] === '*' ? `\\operatorname*{${match[3]}}` : `\\operatorname{${match[3]}}`
  }
  return out
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function highlightEscapedPlainText(safeHtml: string, rawQuery?: string): string {
  const q = (rawQuery || '').trim()
  if (!q) return safeHtml
  const escapedQ = escapeHtml(q)
  if (!escapedQ) return safeHtml
  const re = new RegExp(`(${escapeRegExp(escapedQ)})`, 'gi')
  // Only highlight outside HTML tags (`<strong>`, `<em>`)
  return safeHtml
    .split(/(<[^>]+>)/g)
    .map(part => (part.startsWith('<') ? part : part.replace(re, '<mark class="deck-library-mark">$1</mark>')))
    .join('')
}

function sanitizeRichLinkHref(rawHref: string): string | null {
  const href = String(rawHref || '').trim()
  if (!href) return null
  if (/^(?:\/|\.{1,2}\/|#|https?:\/\/|mailto:)/i.test(href)) return href
  return null
}

function formatEscapedInline(escaped: string): string {
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
}

/**
 * Render inline/display LaTeX math (`$...$` / `$$...$$`), inline code,
 * safe Markdown links, lightweight bold/italic emphasis, and optional
 * search-query `<mark>` highlights.
 */
export function renderOutlineRichHtml(
  text: string,
  macros: KatexMacroMap = {},
  highlightQuery?: string,
): string {
  if (!text) return ''
  const tokens: string[] = []
  const stash = (html: string) => {
    const idx = tokens.length
    tokens.push(html)
    return `@@TLDAOUTLINETOK${idx}@@`
  }

  const mergedMacros: KatexMacroMap = { ...FALLBACK_TIP_MACROS, ...macros }

  // 1. Inline code spans
  let work = text.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    stash(`<code>${highlightEscapedPlainText(escapeHtml(code), highlightQuery)}</code>`),
  )

  // 2. Display math $$...$$
  work = work.replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) => {
    try {
      return stash(
        katex.renderToString(tex.trim(), {
          displayMode: true,
          throwOnError: false,
          strict: false,
          macros: { ...mergedMacros },
        }),
      )
    } catch {
      return stash(`<code>${escapeHtml(tex)}</code>`)
    }
  })

  // 3. Inline math $...$
  work = work.replace(/\$(?:\\.|[^$\n\\])+\$/g, (full: string) => {
    const tex = full.slice(1, -1)
    try {
      return stash(
        katex.renderToString(tex.trim(), {
          displayMode: false,
          throwOnError: false,
          strict: false,
          macros: { ...mergedMacros },
        }),
      )
    } catch {
      return stash(`<code>${escapeHtml(tex)}</code>`)
    }
  })

  // 4. Inline Markdown links [label](href) (safe schemes only; label may hold stashed math/code tokens)
  work = work.replace(/(?<!!)\[([^\[\]\n]+)\]\(([^)\s]+)\)/g, (_m, label: string, rawHref: string) => {
    const href = sanitizeRichLinkHref(rawHref)
    if (!href) return label
    const external = /^https?:\/\//i.test(href)
    const attrs = external ? ' target="_blank" rel="noopener noreferrer"' : ''
    const labelHtml = highlightEscapedPlainText(formatEscapedInline(escapeHtml(label)), highlightQuery)
    return stash(`<a class="fleet-deck-library-link" href="${escapeHtml(href)}"${attrs}>${labelHtml}</a>`)
  })

  // 5. Escape remaining plain text and apply lightweight **bold** / *italic* + optional search highlight
  let safe = formatEscapedInline(escapeHtml(work))
  safe = highlightEscapedPlainText(safe, highlightQuery)

  // 6. Restore stashed HTML (loop so code/math tokens nested inside links expand too).
  for (let pass = 0; pass < 4 && safe.includes('@@TLDAOUTLINETOK'); pass++) {
    safe = safe.replace(/@@TLDAOUTLINETOK(\d+)@@/g, (_m, idx: string) => tokens[Number(idx)] ?? '')
  }
  return safe
}

/**
 * Strip unsafe elements and event handlers from inline SVG markup so
 * hand-drawn vector figures render safely inside Library tiles and cards.
 */
export function sanitizeSvgMarkup(rawSvg: string): string {
  const input = String(rawSvg || '').trim()
  if (!/^<svg[\s>]/i.test(input)) return ''
  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(input, 'image/svg+xml')
    if (doc.querySelector('parsererror')) return ''
    const root = doc.documentElement
    if (!root || root.tagName.toLowerCase() !== 'svg') return ''
    const blocked = root.querySelectorAll('script, foreignObject, iframe, object, embed, link, meta')
    for (const el of blocked) el.remove()
    for (const el of [root, ...root.querySelectorAll('*')]) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase()
        const value = attr.value.trim()
        if (name.startsWith('on') || ((name === 'href' || name === 'xlink:href' || name === 'src') && /^(?:javascript|vbscript|data\s*:\s*text\/html):/i.test(value))) {
          el.removeAttribute(attr.name)
        }
      }
    }
    return root.outerHTML
  } catch {
    return ''
  }
}

export interface LibraryBodyRenderOptions {
  macros?: KatexMacroMap
  highlightQuery?: string
  resolveAssetUrl?: (src: string) => string | null
}

/**
 * Render a Markdown/Quarto Library item body (excluding its top `#`/`##` heading)
 * into rich HTML: KaTeX display & inline math, relative/uploaded images & `.svg`
 * plots, sanitized inline `<svg>`, fenced code blocks + captured outputs,
 * `::: {.notes|.discussion|.alternative|.output}` blocks, pipe tables, and lists.
 */
export function renderLibraryItemBodyHtml(
  rawBody: string,
  { macros = {}, highlightQuery, resolveAssetUrl }: LibraryBodyRenderOptions = {},
): string {
  const inline = (text: string) => renderOutlineRichHtml(text, macros, highlightQuery)
  const lines = String(rawBody || '').replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let i = 0
  let lastWasExecCode = false

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      i++
      continue
    }

    // 1. Inline SVG block (hand-drawn vector figure)
    if (/^<svg\b/i.test(trimmed)) {
      const svgLines = [line]
      if (!/<\/svg>/i.test(line)) {
        i++
        while (i < lines.length) {
          svgLines.push(lines[i])
          if (/<\/svg>/i.test(lines[i])) break
          i++
        }
      }
      i++
      const safeSvg = sanitizeSvgMarkup(svgLines.join('\n'))
      if (safeSvg) out.push(`<div class="fleet-deck-library-inline-svg">${safeSvg}</div>`)
      lastWasExecCode = false
      continue
    }

    // 2. Fenced code block (executable chunk, static code, or captured output)
    const fence = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/)
    if (fence) {
      const fChar = fence[1][0]
      const fLen = fence[1].length
      const info = fence[2].trim()
      const closeRe = new RegExp(`^[ \\t]*${fChar}{${fLen},}[ \\t]*$`)
      const bodyLines: string[] = []
      i++
      while (i < lines.length && !closeRe.test(lines[i])) {
        bodyLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const isExec = /^\{\s*[A-Za-z0-9_+-]+/.test(info)
      const isOutput = /^(?:output|result|stdout|text)\b/i.test(info) || (!info && lastWasExecCode)
      const escapedCode = highlightEscapedPlainText(escapeHtml(bodyLines.join('\n')), highlightQuery)
      const langBadge = info && !isOutput ? `<span class="fleet-deck-library-code-lang">${escapeHtml(info.replace(/^\{|\}$/g, '').split(/\s+/)[0])}</span>` : ''
      const label = isOutput ? '<span class="fleet-deck-library-code-lang">result</span>' : langBadge
      out.push(`<pre class="fleet-deck-library-code${isOutput ? ' is-output' : ''}">${label}<code>${escapedCode}</code></pre>`)
      lastWasExecCode = isExec
      continue
    }

    // 3. Fenced div (::: {.output|.result|.alternative|.discussion|.notes})
    const divOpen = line.match(/^[ \t]*(:{3,})[ \t]*(?:\{([^}]*)\}|([A-Za-z][A-Za-z0-9_-]*))[ \t]*$/)
    if (divOpen) {
      const attrRaw = divOpen[2] !== undefined ? divOpen[2] : `.${divOpen[3]}`
      const isOutputDiv = /\.(?:output|result|stdout)\b/.test(attrRaw)
      const isDiscussion = /\.discussion\b/.test(attrRaw)
      const isAlt = /\.alternative\b/.test(attrRaw)
      const versionMatch = attrRaw.match(/\bversion\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/)
      const sourceMatch = attrRaw.match(/\bsource\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/)
      const tag = versionMatch?.[1] || versionMatch?.[2] || versionMatch?.[3]
        || sourceMatch?.[1] || sourceMatch?.[2] || sourceMatch?.[3]
        || (isOutputDiv ? 'result' : isAlt ? 'alternative' : isDiscussion ? 'discussion' : /\bnotes\b/.test(attrRaw) ? 'notes' : '')
      let depth = 1
      const innerLines: string[] = []
      i++
      while (i < lines.length) {
        if (/^[ \t]*:{3,}[ \t]*(?:\{[^}]*\}|[A-Za-z][A-Za-z0-9_-]*)[ \t]*$/.test(lines[i])) depth++
        else if (/^[ \t]*:{3,}[ \t]*$/.test(lines[i])) {
          depth--
          if (depth === 0) {
            i++
            break
          }
        }
        innerLines.push(lines[i])
        i++
      }
      const innerHtml = renderLibraryItemBodyHtml(innerLines.join('\n'), { macros, highlightQuery, resolveAssetUrl })
      const cls = isOutputDiv
        ? 'fleet-deck-library-code is-output'
        : `fleet-deck-library-note-card${isDiscussion || isAlt ? ' is-discussion' : ''}`
      const meta = tag ? `<div class="fleet-deck-library-note-meta"><span class="fleet-deck-library-version-tag">${escapeHtml(tag)}</span></div>` : ''
      out.push(`<div class="${cls}">${meta}<div class="fleet-deck-library-note-text">${innerHtml}</div></div>`)
      lastWasExecCode = false
      continue
    }

    // 4. Display math $$...$$
    if (trimmed.startsWith('$$')) {
      const mathLines = [line]
      if (!(trimmed.length > 4 && trimmed.endsWith('$$'))) {
        i++
        while (i < lines.length) {
          mathLines.push(lines[i])
          if (lines[i].trim().endsWith('$$')) break
          i++
        }
      }
      i++
      out.push(`<div class="fleet-deck-library-display-math">${inline(mathLines.join('\n'))}</div>`)
      lastWasExecCode = false
      continue
    }

    // 5. Standalone Markdown image ![alt](src){...}
    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)(?:\{[^}]*\})?\s*$/)
    if (imgMatch) {
      i++
      const alt = imgMatch[1]
      const rawSrc = imgMatch[2]
      const resolved = resolveAssetUrl ? resolveAssetUrl(rawSrc) : rawSrc
      if (resolved) {
        const cap = alt ? `<figcaption>${inline(alt)}</figcaption>` : ''
        out.push(`<figure class="fleet-deck-library-figure"><img src="${escapeHtml(resolved)}" alt="${escapeHtml(alt)}" />${cap}</figure>`)
      } else {
        out.push(`<p class="fleet-deck-library-img-missing">[image: ${escapeHtml(alt || rawSrc)}]</p>`)
      }
      lastWasExecCode = false
      continue
    }

    // 6. Pipe table
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const tblLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        tblLines.push(lines[i])
        i++
      }
      const splitRow = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
      const header = splitRow(tblLines[0])
      const bodyRows = tblLines.slice(2).map(splitRow)
      out.push(
        `<table class="fleet-deck-library-table"><thead><tr>${header.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead>`
        + `<tbody>${bodyRows.map(row => `<tr>${row.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`,
      )
      lastWasExecCode = false
      continue
    }

    // 7. Subheading ###+
    const sub = trimmed.match(/^#{3,6}[ \t]+(.+?)(?:[ \t]*\{[^}]*\})?[ \t]*$/)
    if (sub) {
      i++
      out.push(`<div class="fleet-deck-library-fallback-subhead">${inline(sub[1])}</div>`)
      lastWasExecCode = false
      continue
    }

    // 8. Bullet / ordered list
    if (/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(lines[i])) {
        items.push(lines[i].replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/, '').replace(/\s*\{[^{}]*\}\s*$/, ''))
        i++
      }
      out.push(`<ul class="fleet-deck-library-list">${items.map(item => `<li>${inline(item)}</li>`).join('')}</ul>`)
      lastWasExecCode = false
      continue
    }

    // 9. Plain paragraph
    const paraLines: string[] = []
    while (
      i < lines.length
      && lines[i].trim()
      && !/^<svg\b/i.test(lines[i].trim())
      && !/^[ \t]*(`{3,}|~{3,})/.test(lines[i])
      && !/^[ \t]*:{3,}/.test(lines[i])
      && !lines[i].trim().startsWith('$$')
      && !/^!\[([^\]]*)\]\(([^)\s]+)/.test(lines[i].trim())
      && !/^#{1,6}[ \t]+/.test(lines[i].trim())
      && !/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(lines[i])
    ) {
      paraLines.push(lines[i].trim())
      i++
    }
    if (paraLines.length) {
      out.push(`<p class="fleet-deck-library-para">${inline(paraLines.join(' '))}</p>`)
    } else {
      i++
    }
    lastWasExecCode = false
  }

  return out.join('\n')
}
