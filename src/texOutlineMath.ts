/**
 * Pure LaTeX math span scanner and KaTeX HTML renderer for read-mode outlines
 * (`.tex`, `.md`, `.qmd`, and scratch files).
 *
 * Kept free of CSS imports so Node tests can exercise parsing, Markdown masking,
 * and KaTeX macro expansion directly without browser shims.
 */
import katex, { type KatexOptions } from 'katex'

export type KatexMacroMap = NonNullable<KatexOptions['macros']>

export interface OutlineMathSpan {
  /** Inclusive start character offset of the full delimited span (including `$`, `$$`, `\(`, `\[`). */
  from: number
  /** Exclusive end character offset of the full delimited span. */
  to: number
  /** Cleaned LaTeX body ready for KaTeX. */
  tex: string
  displayMode: boolean
}

const ANCHOR_TOKEN_RE = / \{#[\w:-]+(?: \.(?:lead|locked))*\}$/
const LEADING_ANCHOR_RE = /^ \{#[\w:-]+(?: \.(?:lead|locked))*\}(?=\n|$)/
const CONTINUATION_PREFIX_RE = /\n[ \t]*\|[ \t]?/g
const NEW_OUTLINE_ROW_RE = /^(?: *[-#]+ |<!-- end #)/

/** Whether the character at `index` is preceded by an odd number of backslashes. */
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++
  return backslashes % 2 === 1
}

/** Skip a backtick inline code span starting at `i` (returns end offset, or -1 if unclosed on this line). */
function matchInlineCode(text: string, i: number, lineEnd: number): number {
  let ticks = 0
  while (i + ticks < lineEnd && text[i + ticks] === '`') ticks++
  if (ticks === 0) return -1
  let j = i + ticks
  while (j < lineEnd) {
    if (text[j] === '`') {
      let run = 0
      while (j + run < lineEnd && text[j + run] === '`') run++
      if (run === ticks) return j + run
      j += run
      continue
    }
    j++
  }
  return -1
}

/**
 * Find the matching closing delimiter (`$$` or `\]`) for a display math span,
 * allowing multi-line continuation lines (`  | ...`) or raw Markdown display
 * blocks while refusing to cross into a separate outline bullet/heading row.
 */
function findDisplayClose(text: string, startContent: number, closeDelim: '$$' | '\\]'): number {
  let i = startContent
  while (i < text.length) {
    if (text[i] === '\n') {
      const nextLineStart = i + 1
      const rest = text.slice(nextLineStart, Math.min(text.length, nextLineStart + 40))
      if (NEW_OUTLINE_ROW_RE.test(rest)) return -1
      i++
      continue
    }
    if (closeDelim === '$$') {
      if (text[i] === '$' && text[i + 1] === '$' && !isEscaped(text, i)) return i
    } else {
      if (text[i] === '\\' && text[i + 1] === ']' && !isEscaped(text, i)) return i
    }
    i++
  }
  return -1
}

function cleanDisplayTex(raw: string): string {
  return raw
    .replace(LEADING_ANCHOR_RE, '')
    .replace(CONTINUATION_PREFIX_RE, '\n')
    .trim()
}

/**
 * Scan an outline document for inline (`$...$`, `\(...\)`) and display
 * (`$$...$$`, `\[...\]`) math spans, ignoring escaped `\$`, backtick inline
 * code spans, anchor tokens (`{#id}`), and unmatched delimiters.
 */
export function findOutlineMathSpans(body: string): OutlineMathSpan[] {
  const spans: OutlineMathSpan[] = []
  let i = 0
  const len = body.length

  while (i < len) {
    const nl = body.indexOf('\n', i)
    const lineEnd = nl === -1 ? len : nl
    const lineText = body.slice(i, lineEnd)
    const anchorMatch = ANCHOR_TOKEN_RE.exec(lineText)
    const contentEnd = anchorMatch ? i + anchorMatch.index : lineEnd

    // Skip structural closing comment lines cleanly.
    if (/^<!-- end #\w+ -->$/.test(lineText)) {
      i = lineEnd + 1
      continue
    }

    let pos = i
    while (pos < contentEnd) {
      const ch = body[pos]

      // 1. Backtick inline code spans protect their content from math parsing.
      if (ch === '`') {
        const codeEnd = matchInlineCode(body, pos, contentEnd)
        if (codeEnd !== -1) {
          pos = codeEnd
          continue
        }
        pos++
        continue
      }

      // 2. Display math `$$...$$` (single-line or across continuation lines).
      if (ch === '$' && body[pos + 1] === '$' && !isEscaped(body, pos)) {
        // Prefer closing on the same line before scanning continuation lines.
        let closeAt = -1
        for (let j = pos + 2; j + 1 < contentEnd; j++) {
          if (body[j] === '$' && body[j + 1] === '$' && !isEscaped(body, j)) {
            closeAt = j
            break
          }
        }
        if (closeAt === -1) {
          closeAt = findDisplayClose(body, pos + 2, '$$')
        }
        if (closeAt !== -1) {
          const tex = cleanDisplayTex(body.slice(pos + 2, closeAt))
          const spanEnd = closeAt + 2
          if (tex) spans.push({ from: pos, to: spanEnd, tex, displayMode: true })
          pos = spanEnd
          if (spanEnd > lineEnd) {
            // Multi-line display span crossed past the current line: resume scanning after it.
            i = spanEnd
            break
          }
          continue
        }
        pos += 2
        continue
      }

      // 3. Inline math `$...$` on a single line.
      if (ch === '$' && !isEscaped(body, pos)) {
        let closeAt = -1
        for (let j = pos + 1; j < contentEnd; j++) {
          if (body[j] === '$' && !isEscaped(body, j)) {
            // Valid inline TeX math never contains an unescaped `$` inside it:
            // the first unescaped `$` either closes this span or proves the
            // opening `$` was literal currency/text (e.g. `$5 and $10`).
            const nextCh = j + 1 < contentEnd ? body[j + 1] : ''
            const prevCh = body[j - 1]
            const isDouble = nextCh === '$'
            const followedByDigit = /\d/.test(nextCh)
            const looksLikeOpeningDollar = /\s/.test(prevCh) && /[A-Za-z0-9\\]/.test(nextCh)
            if (!isDouble && !followedByDigit && !looksLikeOpeningDollar) {
              closeAt = j
            }
            break
          }
        }
        if (closeAt !== -1) {
          const tex = body.slice(pos + 1, closeAt).trim()
          if (tex) {
            spans.push({ from: pos, to: closeAt + 1, tex, displayMode: false })
            pos = closeAt + 1
            continue
          }
        }
        pos++
        continue
      }

      // 4. LaTeX inline `\(...\)` (single line) and display `\[...\]` (single or multi-line).
      if (ch === '\\' && !isEscaped(body, pos)) {
        const next = body[pos + 1]
        if (next === '(') {
          let closeAt = -1
          for (let j = pos + 2; j + 1 < contentEnd; j++) {
            if (body[j] === '\\' && body[j + 1] === ')' && !isEscaped(body, j)) {
              closeAt = j
              break
            }
          }
          if (closeAt !== -1) {
            const tex = body.slice(pos + 2, closeAt).trim()
            if (tex) {
              spans.push({ from: pos, to: closeAt + 2, tex, displayMode: false })
              pos = closeAt + 2
              continue
            }
          }
          pos += 2
          continue
        }
        if (next === '[') {
          let closeAt = -1
          for (let j = pos + 2; j + 1 < contentEnd; j++) {
            if (body[j] === '\\' && body[j + 1] === ']' && !isEscaped(body, j)) {
              closeAt = j
              break
            }
          }
          if (closeAt === -1) {
            closeAt = findDisplayClose(body, pos + 2, '\\]')
          }
          if (closeAt !== -1) {
            const tex = cleanDisplayTex(body.slice(pos + 2, closeAt))
            const spanEnd = closeAt + 2
            if (tex) spans.push({ from: pos, to: spanEnd, tex, displayMode: true })
            pos = spanEnd
            if (spanEnd > lineEnd) {
              i = spanEnd
              break
            }
            continue
          }
          pos += 2
          continue
        }
      }

      pos++
    }

    if (pos <= lineEnd) {
      i = lineEnd + 1
    }
  }

  return spans
}

/**
 * Replace every math span with an equal-length neutral placeholder (`x`,
 * preserving `\n`) before Markdown parsing so `*` or `_` inside math (e.g.
 * `$a * b$`, `$f_1$ and $f_2$`) can never be paired into bogus `<em>` emphasis,
 * while every character offset in the Markdown AST stays identical to `body`.
 */
export function maskMathSpans(body: string, spans: readonly OutlineMathSpan[]): string {
  if (spans.length === 0) return body
  let out = ''
  let cursor = 0
  for (const span of spans) {
    if (span.from < cursor) continue
    out += body.slice(cursor, span.from)
    out += body.slice(span.from, span.to).replace(/[^\n]/g, 'x')
    cursor = span.to
  }
  return out + body.slice(cursor)
}

/** Render one math span to KaTeX HTML, returning null on empty input or unexpected failure. */
export function renderOutlineMathHtml(
  tex: string,
  displayMode: boolean,
  macros: KatexMacroMap = {},
): string | null {
  const trimmed = tex.trim()
  if (!trimmed) return null
  try {
    // Pass a shallow copy so per-expression `\def`/`\gdef` cannot mutate shared macros.
    return katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: false,
      macros: { ...macros },
    })
  } catch {
    return null
  }
}

/** Extract the project slug from an outline endpoint like `/api/projects/<name>/tex-outline`. */
export function projectFromOutlineEndpoint(endpoint: string): string | null {
  const match = /\/api\/projects\/([^/?#]+)\/tex-outline(?:[/?#]|$)/.exec(endpoint)
  if (!match) return null
  try { return decodeURIComponent(match[1]) } catch { return match[1] }
}
