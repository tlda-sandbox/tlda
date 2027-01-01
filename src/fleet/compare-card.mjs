/**
 * Structured compare() chat card parsing, live status reconciliation, and rendering.
 *
 * `compare()` sends readable Markdown so transcripts and older clients always
 * work, and attaches `metadata.compare` for structured card styling. We also
 * recognize already-sent `compare()` messages from their canonical Markdown
 * structure so historical comparisons in existing threads render with the same
 * quiet card treatment — and reconcile their header badge live against the
 * project's Edits summary as proposals are applied, reverted, superseded, or
 * invalidated by later source edits.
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

/** Extract `project` and `slot_id` from a `/?project=<p>&edits=<slot>` link when metadata omits them. */
function extractTargetFromEditsHref(href) {
  if (typeof href !== 'string' || !href) return { project: null, slotId: null }
  try {
    const url = new URL(href, 'https://tlda.invalid')
    const project = url.searchParams.get('project') || null
    const rawEdits = url.searchParams.get('edits') || null
    const slotId = rawEdits && rawEdits !== '1' ? rawEdits : null
    return { project, slotId }
  } catch {
    // Malformed URL falls back to no extracted target.
    return { project: null, slotId: null }
  }
}

function normalizeOptionIds(meta) {
  if (!meta || typeof meta !== 'object') return []
  if (Array.isArray(meta.option_ids) && meta.option_ids.length) {
    return meta.option_ids.filter(id => typeof id === 'string' && id.trim())
  }
  if (typeof meta.option_id === 'string' && meta.option_id.trim()) {
    return [meta.option_id.trim()]
  }
  return []
}

/**
 * Parse a `compare()` message into structured card fields, or return null for
 * ordinary chat messages.
 *
 * @param {string} rawText
 * @param {{ project?: string, file?: string, line?: number, edited?: boolean, slot_id?: string | null, option_id?: string | null, option_ids?: string[], edits_href?: string | null, entries?: object[] } | null} [compareMeta]
 */
export function parseCompareMessage(rawText, compareMeta = null) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null
  const splitAt = rawText.indexOf('\n\n')
  const firstPara = (splitAt === -1 ? rawText : rawText.slice(0, splitAt)).trim()
  const rest = splitAt === -1 ? '' : rawText.slice(splitAt + 2).trim()

  const batch = Array.isArray(compareMeta?.entries) && firstPara.match(BATCH_HEADER_RE)
  if (batch) {
    const entries = compareMeta.entries.map(entry => {
      const fromHref = extractTargetFromEditsHref(entry?.edits_href)
      return {
        file: typeof entry?.file === 'string' ? entry.file : '',
        line: Number.isFinite(Number(entry?.line)) ? Number(entry.line) : null,
        edited: entry?.edited === true,
        slotId: (typeof entry?.slot_id === 'string' && entry.slot_id.trim()) ? entry.slot_id.trim() : fromHref.slotId,
        optionIds: normalizeOptionIds(entry),
      }
    })
    return {
      status: batch[1],
      project: (typeof compareMeta?.project === 'string' && compareMeta.project.trim()) ? compareMeta.project.trim() : batch[2],
      editsHref: batch[3],
      edited: compareMeta.edited === true,
      slotId: null,
      optionIds: [],
      entries,
      body: rest,
    }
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
  const fromHref = extractTargetFromEditsHref(safeEditsHref)
  const project = (typeof meta?.project === 'string' && meta.project.trim()) ? meta.project.trim() : fromHref.project
  const slotId = (typeof meta?.slot_id === 'string' && meta.slot_id.trim()) ? meta.slot_id.trim() : fromHref.slotId
  const optionIds = normalizeOptionIds(meta)

  return { file, line, why, editsHref: safeEditsHref, edited, project, slotId, optionIds, entries: null, body: rest }
}

/** Resolve one single-slot compare entry against its live summary slot. */
function resolveSingleSlotStatus(entry, slot) {
  if (!slot) return null
  if (slot.stale) return { kind: 'stale', label: 'Passage changed' }

  const liveIds = new Set(Array.isArray(slot.live_option_ids) ? slot.live_option_ids : [])
  const supersededIds = new Set(Array.isArray(slot.superseded_option_ids) ? slot.superseded_option_ids : [])
  const optionIds = Array.isArray(entry.optionIds) ? entry.optionIds : []

  if (optionIds.length > 0) {
    if (optionIds.some(id => liveIds.has(id))) {
      return { kind: 'applied', label: 'Applied · in paper' }
    }
    if (optionIds.every(id => supersededIds.has(id))) {
      return { kind: 'superseded', label: 'Superseded' }
    }
    if (entry.edited) {
      return { kind: 'reverted', label: 'Reverted' }
    }
    if (slot.live_is_applied) {
      return { kind: 'superseded', label: 'Not chosen' }
    }
    if (slot.last_action === 'reverted' && slot.pending_count === 0) {
      return { kind: 'reverted', label: 'Reverted' }
    }
    return { kind: 'proposed', label: 'Proposed edit' }
  }

  // Legacy card carrying slot_id only (no option_id): infer truthfully from slot state.
  if (slot.live_is_applied) {
    return { kind: 'applied', label: 'Applied · in paper' }
  }
  if (slot.last_action === 'reverted' && (entry.edited || slot.pending_count === 0)) {
    return { kind: 'reverted', label: 'Reverted' }
  }
  return {
    kind: entry.edited ? 'applied' : 'proposed',
    label: entry.edited ? 'Applied edit' : 'Proposed edit',
  }
}

/**
 * Reconcile a parsed `compare()` card against the project's live Edits summary.
 * Returns `{ kind, label }` when the live summary speaks for this card's project
 * and slot(s), or `null` to preserve send-time status unchanged.
 */
export function resolveCompareCardStatus(parsed, editsSummary) {
  if (!parsed || !editsSummary || !Array.isArray(editsSummary.slots)) return null
  if (parsed.project && editsSummary.project && parsed.project !== editsSummary.project) return null

  const bySlotId = new Map(editsSummary.slots.map(slot => [slot.slot_id, slot]))

  if (Array.isArray(parsed.entries) && parsed.entries.length > 0) {
    const resolved = parsed.entries
      .map(entry => (entry.slotId ? resolveSingleSlotStatus(entry, bySlotId.get(entry.slotId)) : null))
      .filter(Boolean)
    if (!resolved.length) return null
    const total = parsed.entries.length
    const counts = { applied: 0, proposed: 0, reverted: 0, superseded: 0, stale: 0 }
    for (const r of resolved) counts[r.kind] = (counts[r.kind] || 0) + 1
    if (counts.applied === total) return { kind: 'applied', label: `${total} edits · all in paper` }
    if (counts.stale === total) return { kind: 'stale', label: `${total} edits · passages changed` }
    if (counts.proposed === total) return { kind: 'proposed', label: `${total} edits proposed` }
    if (counts.applied === 0 && counts.proposed === 0) {
      return {
        kind: counts.reverted > 0 ? 'reverted' : 'superseded',
        label: counts.reverted === total ? `${total} edits · reverted` : `${total} edits · none active`,
      }
    }
    const parts = []
    if (counts.applied > 0) parts.push(`${counts.applied} in paper`)
    if (counts.proposed > 0) parts.push(`${counts.proposed} pending`)
    if (counts.reverted > 0) parts.push(`${counts.reverted} reverted`)
    if (counts.superseded > 0) parts.push(`${counts.superseded} superseded`)
    if (counts.stale > 0) parts.push(`${counts.stale} changed`)
    return {
      kind: counts.proposed > 0 ? 'proposed' : counts.applied > 0 ? 'applied' : 'superseded',
      label: `${total} edits · ${parts.join(', ')}`,
    }
  }

  if (!parsed.slotId) return null
  return resolveSingleSlotStatus(parsed, bySlotId.get(parsed.slotId))
}

/**
 * Compact cache-key suffix for `FleetChatShape`'s line render cache: returns `''`
 * for non-compare messages so unrelated chat lines never invalidate when Edits change.
 */
export function compareCardLiveStatusKey(message, editsSummary) {
  if (!editsSummary || !message || message._raw) return ''
  const meta = message.metadata?.compare || null
  const text = typeof message.text === 'string' ? message.text : ''
  if (!meta && !text.includes('Open in Edits') && !text.includes('Option, not in the paper')) return ''
  const parsed = parseCompareMessage(text, meta)
  if (!parsed) return ''
  const live = resolveCompareCardStatus(parsed, editsSummary)
  return live ? `${live.kind}:${live.label}` : ''
}

/** Find the most recent project name referenced by a compare() message in a chat buffer. */
export function latestCompareProjectInMessages(messages) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m._raw) continue
    const meta = m.metadata?.compare
    if (meta && typeof meta.project === 'string' && meta.project.trim()) return meta.project.trim()
    const text = typeof m.text === 'string' ? m.text : ''
    if (!text.includes('Open in Edits')) continue
    const parsed = parseCompareMessage(text, null)
    if (parsed?.project) return parsed.project
  }
  return null
}

/**
 * The passages a card quotes, in order, with what finds the text around each
 * (POST /passage-section): its file, and its words before the change and after.
 * Null for what some other version says, which is not where the change goes.
 */
export function comparePassages(parsed) {
  let entry = parsed.entries ? null : { file: parsed.file, line: parsed.line, slotId: parsed.slotId, optionIds: parsed.optionIds }
  let next = 0, option = 0, heading = '', was = null
  const passages = []
  for (const block of String(parsed.body || '').split(/\n{2,}/)) {
    if (!block.startsWith('>')) {
      heading = block
      if (parsed.entries && /\[Open in Edits\]\([^)]*\)\s*$/.test(block)) {
        entry = parsed.entries[next++] ?? null
        option = 0
        heading = ''
        was = null
      }
      continue
    }
    const words = block.split('\n').map(line => line.replace(/^>\s?/, '')).join('\n')
    const name = /^\*\*(.*?)\*\*/.exec(heading)?.[1] ?? null
    if (!entry?.file || (name && !/\b(?:Now|Option|Before this edit)\b/.test(name))) passages.push(null)
    else {
      // A rewrite is shown whole, under the whole passage it replaces.
      const original = !!name && /\b(?:Now|Before this edit)$/.test(name) && !/~~|\*\*added/.test(heading)
      if (original) was = words
      const shown = [was, words.replace(/\*\*[\s\S]*?\*\*/g, '').replaceAll('~~', ''), words.replace(/~~[\s\S]*?~~/g, '')]
      passages.push({
        group: next, file: entry.file, line: entry.line, slot: entry.slotId ?? null, option: entry.optionIds?.[option] ?? entry.optionIds?.[0] ?? null,
        shown: [...new Set(shown)].filter(text => text?.trim()),
      })
      if (!original) option++
    }
    heading = ''
  }
  return passages
}

// Segment the prose with the math masked at its original UTF-16 offsets.
// A full stop inside a formula never ends a piece of context.
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' })
export function contextPieces(markdown) {
  const masked = markdown.replace(/\$\$[\s\S]+?\$\$|\$[^$\n]+\$|`[^`]+`|\[[^\]]+\]\([^)]+\)/g,
    span => 'X'.repeat(span.length)).replace(/(?<!\n)\n(?!\n)/g, ' ')
  const pieces = []
  let start = 0
  for (const { index, segment } of sentences.segment(masked)) {
    if (/\b(?:e\.g|i\.e|Dr|Mr|Mrs|Prof|Fig|Eq|vs|al)\.\s*$/i.test(segment)) continue
    const end = index + segment.length
    if (markdown.slice(start, end).trim()) {
      pieces.push(markdown.slice(start, end))
      start = end
    }
  }
  if (markdown.slice(start).trim()) pieces.push(markdown.slice(start))
  return pieces
}

/**
 * Render a parsed `compare()` message as a subtle structured card while keeping
 * doc/line linkification, KaTeX math, and inline diff markup intact.
 *
 * @param {NonNullable<ReturnType<typeof parseCompareMessage>>} parsed
 * @param {{ esc: (s: string) => string, renderSegment: (markdown: string) => string, liveStatus?: { kind: string, label: string } | null }} helpers
 */
export function renderCompareCard(parsed, { esc, renderSegment, liveStatus = null }) {
  const kind = liveStatus?.kind || (parsed.edited ? 'applied' : 'proposed')
  const statusLabel = liveStatus?.label || parsed.status || (parsed.edited ? 'Applied edit' : 'Proposed edit')
  const placeHtml = parsed.entries
    ? esc(parsed.project || '')
    : unwrapSingleParagraph(renderSegment(`\`${parsed.file}\`, line ${parsed.line}`))
  const openHtml = parsed.editsHref
    ? `<a href="${esc(parsed.editsHref)}" target="_blank" rel="noopener noreferrer" class="chat-link compare-card__open">Open in Edits</a>`
    : ''
  const whyHtml = parsed.why
    ? `<div class="compare-card__why">${renderSegment(parsed.why)}</div>`
    : ''
  const bodyHtml = parsed.body
    ? `<div class="compare-card__body">${renderSegment(parsed.body)}</div>`
    : ''
  const passages = parsed.project ? comparePassages(parsed) : []
  const passagesAttr = passages.some(Boolean) ? ` data-compare-project="${esc(parsed.project)}" data-compare-passages="${esc(encodeURIComponent(JSON.stringify(passages)))}"` : ''
  const slotAttr = parsed.slotId ? ` data-compare-slot="${esc(parsed.slotId)}"` : ''
  return (
    `<div class="compare-card compare-card--${esc(kind)}" data-compare-kind="${esc(kind)}"${slotAttr}${passagesAttr}>` +
      `<div class="compare-card__header">` +
        `<span class="compare-card__badge">${esc(statusLabel)}</span>` +
        `<span class="compare-card__place">${placeHtml}</span>` +
        openHtml +
      `</div>` +
      whyHtml +
      bodyHtml +
    `</div>`
  )
}
