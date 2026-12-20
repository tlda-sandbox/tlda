// What a spoken highlight card said, and about which marks. Each segment of
// the card's speech starts where the speaker joined, split or merged marks.
// A comment keeps the marks it was spoken about, even after an unmerge.
export type Segment = { start: number; on: string; passages: string[]; createdAt: number }

// A merged card stores speech on one stroke and names all the passages it covered.
export type HighlightComment = { author: string; authorId: string; createdAt: number; text: string; rawTranscript: string; passages?: string[] }

export function highlightComments(meta: Record<string, unknown>): HighlightComment[] {
  return Array.isArray(meta.voiceComments) ? meta.voiceComments.filter(c => typeof c?.text === 'string') : []
}

type Marked = { file: string; line: number; content: string; hlStart: number; hlEnd: number }

function markedLines(meta: Record<string, unknown>): Marked[] {
  const lines = Array.isArray(meta.sourceLines) ? meta.sourceLines : []
  return lines.filter((line): line is Marked => !!line && typeof line === 'object' &&
    line.anchored === true && line.highlighted === true && !line.ambiguous &&
    typeof line.file === 'string' && typeof line.content === 'string' &&
    Number.isFinite(line.line) && Number.isFinite(line.hlStart) && Number.isFinite(line.hlEnd))
}

// A failed source match can nominate unrelated lines. Keep the words the
// reader actually marked on the page when those candidates are ambiguous.
export function highlightExcerpt(meta: Record<string, unknown>) {
  const lines = Array.isArray(meta.sourceLines) ? meta.sourceLines : []
  const uncertain = !!(meta.unresolved || meta.sourceDetached || lines.some(line => line?.ambiguous))
  const text = uncertain ? meta.highlightText || meta.highlightedText : meta.highlightedText || meta.highlightText
  return {
    passage: String(text || '').replace(/\s+/g, ' ').trim(),
    uncertain,
    hasSource: !uncertain && lines.some(line => line?.anchored && line.file && Number.isFinite(line.line)),
  }
}

// Context belongs to the exact occurrence, including a partial word. Never
// expand the columns saved on the mark or guess from a repeated phrase.
export function excerptContext(meta: Record<string, unknown>, excerpt: string) {
  const lines = markedLines(meta)
  if (lines.length !== 1) return null
  const [{ content, hlStart, hlEnd }] = lines
  const span = content.slice(hlStart, hlEnd)
  if (!excerpt || span.trim() !== excerpt) return null
  const start = hlStart + span.length - span.trimStart().length
  const before = content.slice(Math.max(0, start - 32), start).match(/(?:\S+\s*){1,2}$/u)?.[0] ?? ''
  const end = start + excerpt.length
  const after = content.slice(end, end + 32).match(/^(?:\s*\S+){1,2}/u)?.[0] ?? ''
  return { before, after }
}

// The snap has answered: the mark matched text, or failed to.
export function passageSettled(meta: Record<string, unknown>) {
  return Array.isArray(meta.sourceLines) || meta.unresolved === true || meta.sourceDetached === true
}

const between = (text: string) => /^[\s\p{P}~]*$/u.test(text)

// A stroke continues the last one when its source starts where that one
// stopped, on the same line or across one line break, with only spaces and
// punctuation left unmarked in between.
export function continuesPassage(before: Record<string, unknown>, after: Record<string, unknown>) {
  const a = markedLines(before).at(-1)
  const b = markedLines(after)[0]
  if (!a || !b || a.file !== b.file) return false
  if (b.line === a.line) return b.hlStart >= a.hlStart && between(a.content.slice(a.hlEnd, b.hlStart))
  return b.line === a.line + 1 && between(a.content.slice(a.hlEnd)) && between(b.content.slice(0, b.hlStart))
}

// A dictation edit replaces [from, to). Speech already under way when a
// segment began stays with the segment before it.
export function shiftedStart(start: number, from: number, to: number, inserted: number) {
  if (start <= from) return start
  if (start >= to) return start + inserted - (to - from)
  return from + inserted
}

// At a shared boundary (e.g. Merge then Unmerge without speech), the most
// recent segment owns new words. A correction starts inside an earlier one.
export function speechSegment(segments: Segment[], offset: number) {
  for (let i = segments.length - 1; i > 0; i--) {
    if (segments[i].start <= offset) return segments[i]
  }
  return segments[0]
}

const sameMarks = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id))

// Consecutive segments about the same marks are one comment, stored on the
// mark the speaker drew last.
export function spokenComments(text: string, segments: Segment[], end = text.length) {
  const comments: Array<{ on: string; passages: string[]; createdAt: number; text: string; parts: Segment[] }> = []
  segments.forEach((segment, i) => {
    const piece = text.slice(segment.start, Math.min(end, segments[i + 1]?.start ?? end))
    const last = comments.at(-1)
    if (last && sameMarks(last.passages, segment.passages)) {
      last.text += piece
      last.on = segment.on
      last.parts.push(segment)
    } else {
      comments.push({ on: segment.on, passages: segment.passages, createdAt: segment.createdAt, text: piece, parts: [segment] })
    }
  })
  return comments
}
