/**
 * Structured compare() chat card parsing and rendering.
 *
 * `compare()` sends readable Markdown so transcripts and older clients always
 * work, and attaches `metadata.compare` for structured card styling. We also
 * recognize already-sent `compare()` messages from their canonical Markdown
 * structure so historical comparisons in existing threads render with the same
 * quiet card treatment across canvas chat and inbox threads.
 */

const HEADER_RE = /^\*\*`([^`\n]+)`, line (\d+)\.\*\*\s*([\s\S]*)$/
const BATCH_HEADER_RE = /^\*\*(\d+ edits(?: applied| proposed)?)\*\* in ([\w-]+) · \[Open in Edits\]\((\/\?project=[^)\s]+)\)$/
const OPEN_LINK_RE = /(?:\s*·\s*|\s+)\[Open in Edits\]\(([^)\s]+)\)\s*$/
const OPTION_HEADING_RE = /(?:^|\n)\*\*Option, not in the paper(?:\s*\(changes in bold\))?\*\*/
const NOW_HEADING_RE = /(?:^|\n)\*\*Now(?:\s*\(changes in bold\))?\*\*/
const BLOCKQUOTE_RE = /(?:^|\n)>/

/** Strip a single outer `<p>…</p>` wrapper when rendering inline header metadata. */
function unwrapSingleParagraph(html) {
  const trimmed = String(html || '').trim()
  if (trimmed.startsWith('<p>') && trimmed.endsWith('</p>') && trimmed.indexOf('<p>', 3) === -1) {
    return trimmed.slice(3, -4)
  }
  return trimmed
}

/**
 * Parse a `compare()` message into structured card fields, or return null for
 * ordinary chat messages.
 *
 * @param {string} rawText
 * @param {{ project?: string, file?: string, line?: number, edited?: boolean, slot_id?: string | null, edits_href?: string | null, entries?: object[] } | null} [compareMeta]
 */
export function parseCompareMessage(rawText, compareMeta = null) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null
  const splitAt = rawText.indexOf('\n\n')
  const firstPara = (splitAt === -1 ? rawText : rawText.slice(0, splitAt)).trim()
  const rest = splitAt === -1 ? '' : rawText.slice(splitAt + 2).trim()

  const batch = Array.isArray(compareMeta?.entries) && firstPara.match(BATCH_HEADER_RE)
  if (batch) {
    return { status: batch[1], project: batch[2], editsHref: batch[3], edited: compareMeta.edited === true, body: rest }
  }
  const headerMatch = firstPara.match(HEADER_RE)
  if (!headerMatch) return null

  const meta = compareMeta && typeof compareMeta === 'object' ? compareMeta : null
  const file = (typeof meta?.file === 'string' && meta.file.trim()) ? meta.file.trim() : headerMatch[1]
  const parsedLine = Number(meta?.line)
  const line = Number.isFinite(parsedLine) && parsedLine > 0 ? parsedLine : Number(headerMatch[2])
  let why = headerMatch[3].trim()
  let editsHref = typeof meta?.edits_href === 'string' && meta.edits_href.trim() ? meta.edits_href.trim() : null

  const openMatch = why.match(OPEN_LINK_RE)
  if (openMatch) {
    if (!editsHref) editsHref = openMatch[1]
    why = why.slice(0, openMatch.index).trim()
  }

  const hasOptionHeading = OPTION_HEADING_RE.test(rest)
  const hasNowHeading = NOW_HEADING_RE.test(rest)
  const hasBlockquote = BLOCKQUOTE_RE.test(rest)

  // Without explicit compare metadata, require the exact comparisonMessage
  // structure (either an Open in Edits link or a compare section heading with
  // a blockquote) so ordinary messages citing a file and line stay plain text.
  if (!meta) {
    const looksLikeEditsLink = Boolean(editsHref && /[?&]edits=/.test(editsHref))
    if (!looksLikeEditsLink && !(hasBlockquote && (hasOptionHeading || hasNowHeading))) {
      return null
    }
  }

  const edited = typeof meta?.edited === 'boolean'
    ? meta.edited
    : !hasOptionHeading && hasNowHeading

  const safeEditsHref = editsHref && /^(?:\/\?project=|https?:\/\/)/i.test(editsHref) ? editsHref : null
  return { file, line, why, editsHref: safeEditsHref, edited, body: rest }
}

/**
 * Render a parsed `compare()` message as a subtle structured card while keeping
 * doc/line linkification, KaTeX math, and inline diff markup intact.
 *
 * @param {NonNullable<ReturnType<typeof parseCompareMessage>>} parsed
 * @param {{ esc: (s: string) => string, renderSegment: (markdown: string) => string }} helpers
 */
export function renderCompareCard(parsed, { esc, renderSegment }) {
  const kind = parsed.edited ? 'applied' : 'proposed'
  const statusLabel = parsed.status || (parsed.edited ? 'Applied edit' : 'Proposed edit')
  const placeHtml = parsed.project ? esc(parsed.project) : unwrapSingleParagraph(renderSegment(`\`${parsed.file}\`, line ${parsed.line}`))
  const openHtml = parsed.editsHref
    ? `<a href="${esc(parsed.editsHref)}" target="_blank" rel="noopener noreferrer" class="chat-link compare-card__open">Open in Edits</a>`
    : ''
  const whyHtml = parsed.why
    ? `<div class="compare-card__why">${renderSegment(parsed.why)}</div>`
    : ''
  const bodyHtml = parsed.body
    ? `<div class="compare-card__body">${renderSegment(parsed.body)}</div>`
    : ''
  return (
    `<div class="compare-card compare-card--${kind}" data-compare-kind="${kind}">` +
      `<div class="compare-card__header">` +
        `<span class="compare-card__badge">${statusLabel}</span>` +
        `<span class="compare-card__place">${placeHtml}</span>` +
        openHtml +
      `</div>` +
      whyHtml +
      bodyHtml +
    `</div>`
  )
}
