/**
 * highlight-span-match.mjs — shared, DOM-free repeated-substring disambiguation
 * and detach logic for re-anchoring highlights across document rebuilds.
 *
 * Used by both:
 *   - `src/highlightRemap.ts` (HTML / Markdown / Quarto iframe DOM blocks)
 *   - `server/lib/synctex-query.mjs` (LaTeX `.tex` source lines)
 *
 * Contract:
 *   1. Unchanged normalized paragraph/line: honor exact saved `[hlStart, hlEnd)`
 *      offsets directly (never collapse a later occurrence onto the first).
 *   2. Changed text: when the saved span had sibling occurrences in its
 *      original context, or multiple candidate occurrences exist after the edit,
 *      require positive disambiguating boundary context (and strictly better
 *      match to the selected occurrence's context than to any sibling
 *      occurrence's context) with a unique winner — otherwise detach rather
 *      than silently falling back to the first substring.
 */

/**
 * Collapse whitespace runs to a single space and trim ends, returning the
 * normalized string plus `rawIndexOf[k]` (the raw index in `raw` that produced
 * normalized character `k`).
 */
export function normalizeWhitespaceWithMap(raw) {
  const text = String(raw ?? '')
  let out = ''
  const rawIndexOf = []
  let i = 0
  const n = text.length
  while (i < n && /\s/.test(text[i])) i += 1
  while (i < n) {
    if (/\s/.test(text[i])) {
      let j = i
      while (j < n && /\s/.test(text[j])) j += 1
      if (j < n) {
        out += ' '
        rawIndexOf.push(i)
      }
      i = j
    } else {
      out += text[i]
      rawIndexOf.push(i)
      i += 1
    }
  }
  return { text: out, rawIndexOf }
}

/** Find every zero-based `[start, end)` occurrence of `needle` in `haystack`. */
export function findAllOccurrences(haystack, needle) {
  const text = String(haystack ?? '')
  const sub = String(needle ?? '')
  if (!text || !sub) return []
  const hits = []
  let from = 0
  while (from <= text.length - sub.length) {
    const idx = text.indexOf(sub, from)
    if (idx < 0) break
    hits.push({ start: idx, end: idx + sub.length })
    from = idx + 1
  }
  return hits
}

function commonSuffixLen(a, b) {
  let i = a.length - 1
  let j = b.length - 1
  let len = 0
  while (i >= 0 && j >= 0 && a[i] === b[j]) {
    len += 1
    i -= 1
    j -= 1
  }
  return len
}

function commonPrefixLen(a, b) {
  const limit = Math.min(a.length, b.length)
  let len = 0
  while (len < limit && a[len] === b[len]) len += 1
  return len
}

function isWordChar(ch) {
  return !!ch && /\w/.test(ch)
}

/**
 * Measure meaningful boundary context match between a candidate occurrence's
 * `(candPrefix, candSuffix)` and a reference occurrence's `(refPrefix, refSuffix)`.
 * Trims partial-word overlaps at the outer edge of the match so e.g. `"red "` vs
 * `"second "` does not count `"d "` as matching context.
 */
export function scoreBoundaryContext(candPrefix, candSuffix, refPrefix, refSuffix) {
  const leftChars = commonSuffixLen(candPrefix, refPrefix)
  let leftSlice = candPrefix.slice(candPrefix.length - leftChars)
  if (leftChars < candPrefix.length || leftChars < refPrefix.length) {
    const prevCand = candPrefix[candPrefix.length - leftChars - 1]
    const prevRef = refPrefix[refPrefix.length - leftChars - 1]
    if ((isWordChar(prevCand) || isWordChar(prevRef)) && isWordChar(leftSlice[0])) {
      leftSlice = leftSlice.replace(/^\w+/, '')
    }
  }
  const leftScore = leftSlice.replace(/\s+/g, '').length

  const rightChars = commonPrefixLen(candSuffix, refSuffix)
  let rightSlice = candSuffix.slice(0, rightChars)
  if (rightChars < candSuffix.length || rightChars < refSuffix.length) {
    const nextCand = candSuffix[rightChars]
    const nextRef = refSuffix[rightChars]
    if ((isWordChar(nextCand) || isWordChar(nextRef)) && isWordChar(rightSlice[rightSlice.length - 1])) {
      rightSlice = rightSlice.replace(/\w+$/, '')
    }
  }
  const rightScore = rightSlice.replace(/\s+/g, '').length

  const fullLeftExact = refPrefix.length > 0 && candPrefix === refPrefix
  const fullRightExact = refSuffix.length > 0 && candSuffix === refSuffix
  const score = leftScore + rightScore
  // Require at least 3 non-whitespace matched boundary chars (e.g. a real 3+ char
  // word or multi-word boundary, excluding trivial shared glue like `" is "`),
  // unless an entire short prefix/suffix matched identically.
  const positive = score >= 3 || fullLeftExact || fullRightExact
  return { score, leftScore, rightScore, positive }
}

/**
 * Build a normalized saved-span reference preserving exact zero-based offsets
 * and surrounding prefix/suffix context (plus sibling occurrences' contexts when
 * the span repeats inside the saved paragraph/line).
 *
 * @param {{ span?: string, content?: string, hlStart?: number | null, hlEnd?: number | null }} opts
 */
export function buildSavedSpanRef({ span = '', content = '', hlStart = null, hlEnd = null }) {
  const rawContent = String(content ?? '')
  const { text: normContent, rawIndexOf } = normalizeWhitespaceWithMap(rawContent)
  const explicitSpan = String(span ?? '').replace(/\s+/g, ' ').trim()

  let savedStart = null
  let savedEnd = null
  let normSpan = explicitSpan

  if (
    hlStart != null &&
    hlEnd != null &&
    Number.isFinite(Number(hlStart)) &&
    Number.isFinite(Number(hlEnd)) &&
    Number(hlEnd) > Number(hlStart) &&
    rawContent.length > 0
  ) {
    let rawStart = Math.max(0, Math.min(Math.floor(Number(hlStart)), rawContent.length))
    let rawEnd = Math.max(rawStart, Math.min(Math.floor(Number(hlEnd)), rawContent.length))
    while (rawStart < rawEnd && /\s/.test(rawContent[rawStart])) rawStart += 1
    while (rawEnd > rawStart && /\s/.test(rawContent[rawEnd - 1])) rawEnd -= 1
    if (rawEnd > rawStart && rawIndexOf.length > 0) {
      let nStart = -1
      let nEnd = -1
      for (let k = 0; k < rawIndexOf.length; k += 1) {
        const rawIdx = rawIndexOf[k]
        if (nStart < 0 && rawIdx >= rawStart) nStart = k
        if (rawIdx < rawEnd) nEnd = k + 1
      }
      if (nStart >= 0 && nEnd > nStart) {
        const sliced = normContent.slice(nStart, nEnd).trim()
        if (sliced && (!explicitSpan || sliced === explicitSpan)) {
          savedStart = nStart
          savedEnd = nEnd
          normSpan = sliced
        }
      }
    }
  }

  if (!normSpan) normSpan = normContent
  const savedOccurrences = normSpan && normContent ? findAllOccurrences(normContent, normSpan) : []

  // When offsets were omitted (legacy highlight) but the span appears uniquely
  // inside the saved context line, we still know its exact prefix/suffix.
  if (savedStart == null && savedOccurrences.length === 1) {
    savedStart = savedOccurrences[0].start
    savedEnd = savedOccurrences[0].end
  }

  const hasOffsets = savedStart != null && savedEnd != null && normContent.slice(savedStart, savedEnd) === normSpan
  const prefix = hasOffsets ? normContent.slice(0, savedStart) : ''
  const suffix = hasOffsets ? normContent.slice(savedEnd) : ''
  const otherContexts = hasOffsets
    ? savedOccurrences
      .filter(o => o.start !== savedStart)
      .map(o => ({
        prefix: normContent.slice(0, o.start),
        suffix: normContent.slice(o.end),
      }))
    : []

  return {
    span: normSpan,
    normContent,
    hasOffsets,
    savedStart,
    savedEnd,
    prefix,
    suffix,
    hadContext: hasOffsets && (prefix.length > 0 || suffix.length > 0),
    savedTotalOccurrences: savedOccurrences.length,
    otherContexts,
  }
}

/**
 * Resolve a saved span reference against candidate blocks `{ text, lineDist, ... }`.
 *
 * Returns `{ candidate, start, end, occurrences, exactUnchanged }` on a positive,
 * unambiguous match, or `null` when the highlight must detach rather than jump
 * to an unverified or sibling occurrence.
 *
 * @template {{ text: string, lineDist?: number }} T
 * @param {ReturnType<typeof buildSavedSpanRef>} savedRef
 * @param {T[]} candidates
 * @returns {{ candidate: T, start: number, end: number, occurrences: number, exactUnchanged: boolean } | null}
 */
export function resolveSavedSpanInCandidates(savedRef, candidates) {
  if (!savedRef?.span || !Array.isArray(candidates) || candidates.length === 0) return null

  // 1) Unchanged normalized paragraph/line fast path: preserve exact saved
  //    offsets so layout-only reflows/wraps never jump between repeated spans.
  if (savedRef.normContent) {
    const unchanged = candidates
      .filter(c => c.text === savedRef.normContent)
      .sort((a, b) => (a.lineDist ?? 0) - (b.lineDist ?? 0))
    if (unchanged.length > 0) {
      const target = unchanged[0]
      const occ = findAllOccurrences(target.text, savedRef.span)
      if (savedRef.hasOffsets && target.text.slice(savedRef.savedStart, savedRef.savedEnd) === savedRef.span) {
        return {
          candidate: target,
          start: savedRef.savedStart,
          end: savedRef.savedEnd,
          occurrences: occ.length,
          exactUnchanged: true,
        }
      }
      if (occ.length === 1) {
        return {
          candidate: target,
          start: occ[0].start,
          end: occ[0].end,
          occurrences: 1,
          exactUnchanged: true,
        }
      }
      // Unchanged text with multiple occurrences and no saved offsets to tell
      // which one was selected: detach rather than guessing the first.
      return null
    }
  }

  // 2) Changed text: enumerate every occurrence across all candidate blocks.
  const allOccurrences = []
  for (const candidate of candidates) {
    const occ = findAllOccurrences(candidate.text, savedRef.span)
    for (const o of occ) {
      allOccurrences.push({
        candidate,
        start: o.start,
        end: o.end,
        occurrencesInCandidate: occ.length,
        candPrefix: candidate.text.slice(0, o.start),
        candSuffix: candidate.text.slice(o.end),
        lineDist: candidate.lineDist ?? 10_000,
      })
    }
  }
  if (allOccurrences.length === 0) return null

  const needsDisambiguation =
    savedRef.savedTotalOccurrences > 1 ||
    savedRef.otherContexts.length > 0 ||
    allOccurrences.length > 1

  // Globally unique span with no competing sibling occurrence in original text:
  // unambiguous without needing surrounding words to remain intact.
  if (!needsDisambiguation) {
    const only = allOccurrences[0]
    return {
      candidate: only.candidate,
      start: only.start,
      end: only.end,
      occurrences: 1,
      exactUnchanged: false,
    }
  }

  // Repeated or multi-occurrence span on changed text: require saved boundary
  // context that positively identifies one unique surviving occurrence AND
  // beats every unselected sibling occurrence's context.
  if (!savedRef.hadContext) return null

  const scored = []
  for (const occ of allOccurrences) {
    const savedCtx = scoreBoundaryContext(occ.candPrefix, occ.candSuffix, savedRef.prefix, savedRef.suffix)
    let otherMaxScore = 0
    for (const alt of savedRef.otherContexts) {
      const altCtx = scoreBoundaryContext(occ.candPrefix, occ.candSuffix, alt.prefix, alt.suffix)
      if (altCtx.score > otherMaxScore) otherMaxScore = altCtx.score
    }
    if (!savedCtx.positive) continue
    if (savedRef.otherContexts.length > 0 && savedCtx.score <= otherMaxScore) continue
    const ctxMargin = savedCtx.score - otherMaxScore
    scored.push({
      ...occ,
      score: savedCtx.score,
      ctxMargin,
    })
  }

  if (scored.length === 0) return null

  scored.sort((a, b) =>
    b.score - a.score ||
    b.ctxMargin - a.ctxMargin ||
    a.lineDist - b.lineDist,
  )

  const best = scored[0]
  if (scored.length > 1) {
    const second = scored[1]
    // Genuine tie on context score within the same block (or identical score
    // and margin at the same distance): cannot positively disambiguate -> detach.
    if (
      second.score === best.score &&
      second.ctxMargin === best.ctxMargin &&
      (second.candidate === best.candidate || second.lineDist === best.lineDist)
    ) {
      return null
    }
  }

  return {
    candidate: best.candidate,
    start: best.start,
    end: best.end,
    occurrences: best.occurrencesInCandidate,
    exactUnchanged: false,
  }
}
