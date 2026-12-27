import { RangeSet, StateEffect, StateField, type EditorState, type Text } from '@codemirror/state'
import { Decoration, EditorView, GutterMarker, gutterLineClass, type DecorationSet } from '@codemirror/view'
import { highlightComments, highlightExcerpt, type HighlightComment } from '../highlightCards'
import { react, unsafe__withoutCapture } from '@tldraw/state'
import type { Editor, TLHighlightShape, TLShapeId } from 'tldraw'
import { normalizeSourceFile, type SourceLineMeta } from '../sourceLocation'
import type { PaperRow, PendingPaperReview, SourceJump } from '../sourceEditorJump'
import { textDigest } from '../historyPageProof'
import { currentDocumentInfo } from '../loaders/types'
import { getCameraLinked, subscribeCameraLinked } from '../cameraLink'
import { onReviewHighlight, reviewLocation } from '../useYjsSync'

type Mark = { id: string; color: string; lines: SourceLineMeta[]; html: boolean; comment?: string }
type Passage = { from: number; to: number; id: string; color: string }

// HTML anchors are offsets in rendered text. Only use them as columns
// when the selected text has one unambiguous location on the source line.
function ranges(doc: Text, mark: Mark): Passage[] {
  const result: Passage[] = []
  for (const line of mark.lines) {
    if (!line.anchored || !Number.isInteger(line.line) || line.line < 1 || line.line > doc.lines) continue
    const row = doc.line(line.line)
    const { content, hlStart: a, hlEnd: b } = line
    let from = row.from, to = row.from
    if (!line.ambiguous && content && a != null && b != null && Number.isInteger(a)
        && Number.isInteger(b) && a >= 0 && b > a && b <= content.length) {
      const text = content.slice(a, b)
      const offset = content === row.text ? a : mark.html ? row.text.indexOf(text) : -1
      if (offset >= 0 && (content === row.text || row.text.lastIndexOf(text) === offset)) {
        from += offset
        to = from + text.length
      }
    }
    result.push({ id: mark.id, color: mark.color, from, to })
  }
  return result
}

export const reviewMarks = StateEffect.define<Mark[]>()
export const reviewTarget = StateEffect.define<string | undefined>()
export const reviewing = StateEffect.define<boolean>()
type SourceRange = { from: number; to: number }
type Suggestion = SourceRange & { reason: string; component: string; gutter: boolean; paper?: PaperRow[] }
export const proseResults = StateEffect.define<Suggestion[]>()
export const prosePaperRows = StateEffect.define<(SourceRange & { paper: PaperRow[] })[]>()
export const dismissProse = StateEffect.define<null>()
// Suggestions belong only to this editor. They never enter the annotation
// store, the shared text, or the undo history.
const suggestions = StateField.define<{ visible: Suggestion[]; dismissed: Suggestion[] }>({
  create: () => ({ visible: [], dismissed: [] }),
  update(previous, tr) {
    let { visible, dismissed } = previous
    if (tr.docChanged) {
      const map = (items: Suggestion[]) => items.flatMap(s => {
        if (tr.changes.touchesRange(s.from, s.to)) return []
        // Source offsets follow edits. Page coordinates belong to one build.
        const { paper, ...source } = s
        return [{ ...source, from: tr.changes.mapPos(s.from, 1), to: tr.changes.mapPos(s.to, -1) }]
      })
      visible = map(visible)
      dismissed = map(dismissed)
    }
    for (const effect of tr.effects) {
      if (effect.is(proseResults)) {
        visible = effect.value.filter(s => !dismissed.some(d =>
          d.from === s.from && d.to === s.to && d.reason === s.reason))
      }
      if (effect.is(prosePaperRows)) {
        visible = visible.map(s => {
          const rows = effect.value.filter(row => row.from === s.from && row.to === s.to).flatMap(row => row.paper)
          if (!rows.length) return s
          const all = [...(s.paper ?? []), ...rows]
          const unique = new Map(all.map(row => [JSON.stringify([row.filename, row.sha256, row.y, row.xStart, row.xEnd]), row]))
          return { ...s, paper: [...unique.values()] }
        })
      }
      if (effect.is(dismissProse)) {
        const cursor = tr.newSelection.main.head
        const current = visible.find(s => s.from <= cursor && cursor < s.to)
        if (current) {
          dismissed = [...dismissed, current]
          visible = visible.filter(s => s !== current)
        }
      }
    }
    return visible === previous.visible && dismissed === previous.dismissed ? previous : { visible, dismissed }
  },
})

export function currentSuggestion(state: EditorState) {
  const cursor = state.selection.main.head
  return state.field(suggestions, false)?.visible.find(s => s.from <= cursor && cursor < s.to)
}

function suggestionColor(s: Suggestion) {
  return s.component === 'proof' ? '#9955ff' : s.component === 'expo:chatty' ? '#edac23' : '#fa6156'
}

export function paperSuggestions(state: EditorState) {
  if (!state.field(field).enabled) return []
  return state.field(suggestions).visible.flatMap(s =>
    (s.paper ?? []).map(row => ({ ...row, color: suggestionColor(s), gutter: s.gutter })))
}

type ProseResponse<T> = { revision: string; sha256: string; paperBuild?: number; spans: T[] }
type CheckedSuggestion = Suggestion & { pendingPaper?: (SourceRange & { filename: string })[] }

export async function checkEditorProse(view: EditorView, url: string, signal: AbortSignal,
  onPending?: (pending: PendingPaperReview) => void) {
  const snapshot = view.state.doc
  const response = await fetch(url, { signal, cache: 'no-store' })
  const result: ProseResponse<CheckedSuggestion> & { error?: string; paperError?: string } = await response.json()
  if (!response.ok) throw new Error(result.error || 'Prose check returned HTTP ' + response.status)
  const digest = await textDigest(snapshot.toString())
  if (signal.aborted || snapshot !== view.state.doc) return
  if (digest !== result.sha256) {
    throw new Error('Editor differs from the saved text. Suggestions paused.')
  }
  view.dispatch({ effects: proseResults.of(result.spans) })
  if (result.paperError) throw new Error(result.paperError)
  if (onPending && result.paperBuild) {
    const missing = new Map<string, { range: SourceRange; suggestion: Suggestion }[]>()
    for (const suggestion of result.spans) {
      for (const { filename, from, to } of suggestion.pendingPaper ?? []) {
        if (!missing.has(filename)) missing.set(filename, [])
        missing.get(filename)!.push({ range: { from, to }, suggestion })
      }
    }
    const requested = new Set<string>()
    if (missing.size) onPending({
      pages: new Set(missing.keys()),
      async place(filename, pageSha256) {
        const key = `${filename}:${pageSha256}`
        if (signal.aborted || view.state.doc !== snapshot || requested.has(key)) return
        const visible = view.state.field(suggestions).visible
        const pending = missing.get(filename)?.filter(({ suggestion }) => visible.some(s =>
          s.from === suggestion.from && s.to === suggestion.to && s.reason === suggestion.reason))
        if (!pending?.length) return
        requested.add(key)
        const { revision, sha256, paperBuild } = result
        try {
          const response = await fetch(url, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename, pageSha256, revision, sha256, paperBuild, spans: pending.map(s => s.range) }) })
          if (!response.ok) return
          const placed: ProseResponse<SourceRange & { paper?: PaperRow[] }> = await response.json()
          if (signal.aborted || view.state.doc !== snapshot || placed.revision !== revision ||
              placed.sha256 !== sha256 || placed.paperBuild !== paperBuild || placed.spans.length !== pending.length) return
          const rows = pending.flatMap(({ range, suggestion: { from, to } }, index) => {
            const part = placed.spans[index]
            return part.from === range.from && part.to === range.to && part.paper?.length ? [{ from, to, paper: part.paper }] : []
          })
          if (rows.length) view.dispatch({ effects: prosePaperRows.of(rows) })
        } catch (error) {
          if (!signal.aborted) console.warn('Could not refresh paper Review for ' + filename, error)
        }
      },
    })
  }
  return view.state.field(suggestions).visible.length
}
const field = StateField.define<{ marks: Mark[]; spans: Passage[]; enabled: boolean; active?: string }>({
  create: () => ({ marks: [], spans: [], enabled: false }),
  update(previous, tr) {
    let { marks, spans, enabled, active } = previous
    if (tr.docChanged) {
      spans = spans.flatMap(span => {
        const from = tr.changes.mapPos(span.from, 1)
        if (span.from === span.to) return [{ ...span, from, to: from }]
        const to = tr.changes.mapPos(span.to, -1)
        return to > from ? [{ ...span, from, to }] : []
      })
    }
    // Typing maps the passage through the edit. Keep its note while editing.
    if (tr.selection && !tr.docChanged) active = undefined
    for (const effect of tr.effects) {
      if (effect.is(reviewing)) enabled = effect.value
      if (effect.is(reviewTarget)) active = effect.value
      if (effect.is(reviewMarks)) {
        // Preserve positions already mapped through local and remote edits
        // when a different mark is added or a voice comment arrives.
        const old = new Map(marks.map(m => [m.id, m]))
        const mapped = new Map<string, Passage[]>()
        for (const span of spans) {
          const existing = mapped.get(span.id)
          if (existing) existing.push(span)
          else mapped.set(span.id, [span])
        }
        marks = effect.value
        spans = marks.flatMap(mark => {
          const was = old.get(mark.id)
          if (!was || JSON.stringify(was.lines) !== JSON.stringify(mark.lines)) return ranges(tr.newDoc, mark)
          return (mapped.get(mark.id) || []).map(s => ({ ...s, color: mark.color }))
        }).sort((a, b) => a.from - b.from)
      }
    }
    if (!enabled) active = undefined
    return spans === previous.spans && enabled === previous.enabled && marks === previous.marks && active === previous.active
      ? previous : { marks, spans, enabled, active }
  },
})

class LineHint extends GutterMarker {
  elementClass = 'cm-review-line'
}
const hint = new LineHint()
class ParagraphHint extends GutterMarker {
  elementClass = 'cm-prose-gutter'
}
const paragraphHint = new ParagraphHint()
export const sourceReview = [
  field,
  suggestions,
  EditorView.decorations.compute([suggestions, field], state => {
    if (!state.field(field).enabled) return Decoration.none
    return Decoration.set(state.field(suggestions).visible.filter(s => !s.gutter).map(s => {
      const color = suggestionColor(s)
      return Decoration.mark({ class: 'cm-prose-suggestion', attributes: {
        title: s.reason, style: 'background-color:color-mix(in srgb,' + color + ' 22%,transparent)',
      } }).range(s.from, s.to)
    }), true)
  }),
  gutterLineClass.compute([suggestions, field], state => RangeSet.of(
    state.field(field).enabled ? state.field(suggestions).visible.filter(s => s.gutter)
      .map(s => paragraphHint.range(state.doc.lineAt(s.from).from)) : [], true)),
  EditorView.baseTheme({ '.cm-gutterElement.cm-prose-gutter': { boxShadow: 'inset 2px 0 #edac23' } }),
  EditorView.decorations.compute([field], (state): DecorationSet => {
    const { enabled, spans } = state.field(field)
    if (!enabled) return Decoration.none
    return Decoration.set(spans.filter(s => s.to > s.from).map(s => {
      // Keep the stroke's native color space, including Display P3 on iPad.
      const space = s.color.startsWith('color(display-p3') ? 'display-p3' : 'srgb'
      const tint = (opacity: number) => `color-mix(in ${space}, ${s.color} ${opacity}%, transparent)`
      return Decoration.mark({
        class: 'cm-review-mark',
        attributes: { style: `background-color:${tint(25)};box-shadow:0 0 4px ${tint(40)}` },
      }).range(s.from, s.to)
    }), true)
  }),
  gutterLineClass.compute([field], state => {
    const { enabled, spans } = state.field(field)
    return RangeSet.of(enabled ? spans.filter(s => s.to === s.from).map(s => hint.range(state.doc.lineAt(s.from).from)) : [], true)
  }),
  EditorView.baseTheme({ '.cm-gutterElement.cm-review-line': { boxShadow: 'inset 2px 0 #ef4444' } }),
]

export function reviewPosition(state: EditorState, id: string) {
  return state.field(field, false)?.spans.find(s => s.id === id)?.from
}

export function followReview(editor: Editor, jump: (target: SourceJump) => 'defer' | void,
  unmatched?: (passage: string) => void) {
  // Sync can deliver the invitation before the edited shape. In that case
  // wait for the corresponding range, never jump to the mark's old location.
  let pending: { id: string; location: string; local?: boolean } | undefined
  const cancel = () => { pending = undefined }
  const follow = () => {
    if (!pending || (!pending.local && !getCameraLinked())) return
    const mark = editor.getShape(pending.id as TLShapeId)
    if (mark?.type !== 'highlight') return
    const lines = Array.isArray(mark.meta.sourceLines) ? mark.meta.sourceLines as SourceLineMeta[] : []
    if (reviewLocation(lines) !== pending.location) return
    const invitation = pending
    pending = undefined
    if (mark.meta.sourceDetached || mark.meta.draft || mark.meta.onEmbedded || mark.meta.diffTrigger ||
        editor.isShapeHidden(mark.id)) return
    const first = lines.find(l => l?.anchored && l.highlighted)
    if (!first?.anchored || !first.file || !Number.isInteger(first.line) || first.line < 1 ||
        mark.meta.unresolved || lines.some(line => line?.ambiguous)) {
      unmatched?.(highlightExcerpt(mark.meta).passage)
      return
    }
    if (jump({ file: first.file, line: first.line, highlightId: mark.id, linked: true }) === 'defer') {
      pending = invitation
    }
  }
  const unsubscribe = onReviewHighlight(signal => {
    if (!getCameraLinked() || typeof signal.id !== 'string') return
    pending = signal
    follow()
  })
  const local = (id: string, location: string) => {
    pending = { id, location, local: true }
    follow()
  }
  const unlink = subscribeCameraLinked(() => { if (!pending?.local) cancel() })
  const stop = editor.store.listen(follow, { scope: 'document', source: 'remote' })
  return { local, cancel, retry: follow, dispose() { cancel(); unsubscribe(); unlink(); stop() } }
}

// The counter and both navigation directions share one source order. A
// handwritten stroke and a checker suggestion can start on the same word.
function reviewList(state: EditorState) {
  const { spans, active } = state.field(field)
  const seen = new Set<string>()
  const starts: { pos: number; id?: string; suggestion?: Suggestion }[] = []
  for (const span of spans) {
    if (!seen.has(span.id)) starts.push({ pos: span.from, id: span.id })
    seen.add(span.id)
  }
  for (const suggestion of state.field(suggestions).visible) starts.push({ pos: suggestion.from, suggestion })
  starts.sort((a, b) => a.pos - b.pos)
  const cursor = state.selection.main.head
  const suggestion = active ? undefined : currentSuggestion(state)
  const id = active || (!suggestion ? spans.find(s => s.from <= cursor && cursor < s.to)?.id : undefined)
  const index = starts.findIndex(s => id ? s.id === id : !!suggestion && s.suggestion === suggestion)
  return { starts, index }
}

export function reviewFeedback(state: EditorState) {
  const { enabled, marks } = state.field(field)
  if (!enabled) return null
  const { starts, index } = reviewList(state)
  const item = starts[index]
  const note = item?.id ? marks.find(m => m.id === item.id)?.comment : undefined
  return { position: index + 1, total: starts.length, note, reason: item?.suggestion?.reason }
}

export function stepReview(view: EditorView, direction: 1 | -1) {
  const { starts, index } = reviewList(view.state)
  if (!starts.length) return
  const cursor = view.state.selection.main.head
  const next = index >= 0 ? starts[(index + direction + starts.length) % starts.length]
    : direction > 0 ? starts.find(s => s.pos >= cursor) ?? starts[0]
    : starts.reverse().find(s => s.pos <= cursor) ?? starts[0]
  if (!next) return
  view.dispatch({ selection: { anchor: next.pos }, effects: [
    reviewTarget.of(next.id), EditorView.scrollIntoView(next.pos, { y: 'center' }),
  ] })
  view.focus()
}

export function trackReviewMarks(editor: Editor, view: EditorView, project: string, file: string,
  strokeColor: (shape: TLHighlightShape) => string) {
  // A highlight keeps the project name it was made under.
  const names = () => [project, ...(currentDocumentInfo?.name === project && currentDocumentInfo.formerNames || [])]
  const refresh = () => {
    const marks: Mark[] = []
    const comments = new Map<string, HighlightComment[]>()
    for (const shape of editor.getCurrentPageShapes()) {
      if (shape.type !== 'highlight') continue
      const { meta, id } = shape
      if (editor.isShapeHidden(id) || meta.onEmbedded || meta.unresolved || meta.sourceDetached || meta.diffTrigger || meta.draft ||
          (meta.projectName && !names().includes(String(meta.projectName)))) continue
      if (!Array.isArray(meta.sourceLines)) continue
      for (const comment of highlightComments(meta)) {
        for (const passage of comment.passages?.length ? comment.passages : [id]) {
          const list = comments.get(passage) ?? []
          list.push(comment)
          comments.set(passage, list)
        }
      }
      const lines = (meta.sourceLines as SourceLineMeta[]).filter(line =>
        line?.anchored && line.highlighted && normalizeSourceFile(line.file) === normalizeSourceFile(file))
      if (lines.length) marks.push({ id, lines, color: strokeColor(shape), html: !!meta.htmlPageShapeId })
    }
    for (const mark of marks) {
      mark.comment = comments.get(mark.id)?.sort((a, b) => a.createdAt - b.createdAt).map(c => c.text).join('\n')
    }
    view.dispatch({ effects: reviewMarks.of(marks) })
  }
  const stopTheme = react('review highlight colors', () => {
    editor.getCurrentTheme()
    editor.getColorMode()
    unsafe__withoutCapture(refresh)
  })
  const stopMarks = editor.store.listen(({ changes }) => {
    if ([...Object.values(changes.added), ...Object.values(changes.removed),
      ...Object.values(changes.updated).flatMap(([before, after]) =>
        before.typeName === 'shape' && before.type === 'highlight' &&
        after.typeName === 'shape' && after.type === 'highlight' &&
        (before.meta !== after.meta || before.props.color !== after.props.color) ? [after] : [])]
      .some(record => record.typeName === 'shape' && record.type === 'highlight')) refresh()
  }, { scope: 'document' })
  return () => { stopMarks(); stopTheme() }
}
