import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { Compartment, EditorState, Prec, StateEffect, StateField, type Range, type Text } from '@codemirror/state'
import { foldGutter, foldKeymap, foldService } from '@codemirror/language'
import { markdownLanguage } from '@codemirror/lang-markdown'
import { Decoration, EditorView, hoverTooltip, keymap, WidgetType, type DecorationSet } from '@codemirror/view'
import { getCM } from '@replit/codemirror-vim'
import 'katex/dist/katex.min.css'
import { createOutlineEditor } from './deckOutlineCodeMirror'
import {
  findOutlineMathSpans,
  maskMathSpans,
  renderOutlineMathHtml,
  type KatexMacroMap,
  type OutlineMathSpan,
} from './texOutlineMath'
import { getVimMode, subscribeVimMode } from './vimMode'

const token = / \{#([\w:-]+)(?: \.(?:lead|locked))*\}$/
type Frame = { start: number; level: number; env?: string }

// A sentence that wraps continues under its own first word, so the left edge
// of every row still shows its depth.
const hang = (columns: number) => ({ style: `padding-left: calc(6px + ${columns}ch); text-indent: -${columns}ch` })

const hidden = Decoration.replace({})
const anchor = Decoration.mark({ class: 'cm-outline-id' })

class OutlineMathWidget extends WidgetType {
  readonly html: string
  readonly displayMode: boolean
  readonly tex: string
  constructor(html: string, displayMode: boolean, tex: string) {
    super()
    this.html = html
    this.displayMode = displayMode
    this.tex = tex
  }
  eq(other: OutlineMathWidget): boolean {
    return other.html === this.html && other.displayMode === this.displayMode
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = this.displayMode ? 'tex-outline-math tex-outline-math--display' : 'tex-outline-math tex-outline-math--inline'
    el.dataset.tex = this.tex
    el.innerHTML = this.html
    return el
  }
  ignoreEvent(): boolean {
    return false
  }
}

/** Structural fold ranges are independent of read/edit mode and KaTeX macros. */
function indexFolds(doc: Text): Map<number, { from: number; to: number }> {
  const folds = new Map<number, { from: number; to: number }>()
  const stack: Frame[] = []
  let end = 0
  function finish(to: number) {
    const { start } = stack.pop()!
    const from = doc.lineAt(start).to
    if (to > from) folds.set(start, { from, to })
  }
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i)
    const { text } = line
    if (!text.trim()) continue
    if (/^ +\| /.test(text)) {
      end = line.to
      continue
    }
    const close = /^<!-- end #(\w+) -->$/.exec(text)
    if (close && stack.some(f => f.env === close[1])) {
      while (stack.at(-1)?.env !== close[1]) finish(end)
      finish(line.to)
    } else {
      const row = /^( *)(#{1,4}|-) /.exec(text)
      if (!row) continue
      const heading = row[2] !== '-'
      const level = heading ? row[2].length : 5 + row[1].length / 2
      const id = token.exec(text)
      const env = heading && /^#### \\begin\s*\{/.test(text) ? id?.[1] : undefined
      while (stack.length && stack.at(-1)!.level >= level && !stack.at(-1)!.env && !env) finish(end)
      if (env) while (stack.length && stack.at(-1)!.level >= 5) finish(end)
      stack.push({ start: line.from, level, env })
    }
    end = line.to
  }
  while (stack.length) finish(end)
  return folds
}

function insideAnySpan(from: number, to: number, spans: readonly OutlineMathSpan[]): boolean {
  return spans.some(span => from >= span.from && to <= span.to)
}

function outlineRowId(doc: Text, lineNumber: number): string | null {
  let line = doc.line(Math.max(1, Math.min(lineNumber, doc.lines)))
  while (line.number > 1 && /^ +\| /.test(line.text)) line = doc.line(line.number - 1)
  return token.exec(line.text)?.[1] ?? null
}

function sourceLineFromOffset(source: string, offset: number): number {
  const limit = Math.max(0, Math.min(offset, source.length))
  let line = 1
  for (let i = 0; i < limit; i++) {
    if (source.charCodeAt(i) === 10) line++
  }
  return line
}

function snapshotBaseLineOffset(snapshot: Pick<TexOutlineSnapshot, 'sourceStartLine'>): number {
  const start = Number(snapshot.sourceStartLine)
  return Number.isFinite(start) && start >= 1 ? Math.floor(start) - 1 : 0
}

function sourceLineBounds(source: string, span: [number, number], baseLineOffset = 0): [number, number] {
  const startLine = sourceLineFromOffset(source, span[0]) + baseLineOffset
  const endOffset = Math.max(span[0], span[1] > span[0] ? span[1] - 1 : span[0])
  const endLine = sourceLineFromOffset(source, endOffset) + baseLineOffset
  return [startLine, endLine]
}

export function outlineRowSourceLine(snapshot: TexOutlineSnapshot, doc: Text, lineNumber: number): number | null {
  const id = outlineRowId(doc, lineNumber)
  if (!id || !Object.hasOwn(snapshot.spans, id)) return null
  const span = snapshot.spans[id]
  if (!span || !Number.isFinite(span[0]) || span[0] < 0) return null
  return sourceLineFromOffset(snapshot.source, span[0]) + snapshotBaseLineOffset(snapshot)
}

export function outlineRowLineForSourceLine(
  snapshot: TexOutlineSnapshot,
  doc: Text,
  sourceLine: number | null | undefined,
): number | null {
  if (sourceLine == null || !Number.isFinite(sourceLine) || sourceLine < 1) return null
  const baseLineOffset = snapshotBaseLineOffset(snapshot)
  let best: { lineNumber: number; spanSize: number } | null = null
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i)
    if (!line.text.trim() || /^ +\| /.test(line.text)) continue
    const id = token.exec(line.text)?.[1]
    if (!id || !Object.hasOwn(snapshot.spans, id)) continue
    const span = snapshot.spans[id]
    if (!span || !Number.isFinite(span[0]) || !Number.isFinite(span[1])) continue
    const [startLine, endLine] = sourceLineBounds(snapshot.source, span, baseLineOffset)
    if (sourceLine < startLine || sourceLine > endLine) continue
    const spanSize = Math.max(0, span[1] - span[0])
    if (!best || spanSize < best.spanSize) best = { lineNumber: i, spanSize }
  }
  return best?.lineNumber ?? null
}

/**
 * Build all outline visual decorations (row classes, hanging indents, hidden
 * heading markers & `{#...}` anchors, KaTeX math widgets, and Markdown inline
 * styles) in one sorted, conflict-free `DecorationSet`. Provided via a
 * `StateField` so multi-line display math `Decoration.replace` spans work cleanly.
 */
export function buildOutlineDecorations(
  doc: Text,
  options: {
    reading: boolean
    markdownInline: boolean
    macros?: KatexMacroMap
    jumpableIds?: ReadonlySet<string>
    activeRowLineNumber?: number | null
  },
): DecorationSet {
  const { reading, markdownInline, macros = {}, jumpableIds, activeRowLineNumber = null } = options
  const decos: Range<Decoration>[] = []
  const body = doc.toString()

  const renderedMathSpans: OutlineMathSpan[] = []
  if (reading) {
    for (const span of findOutlineMathSpans(body)) {
      const html = renderOutlineMathHtml(span.tex, span.displayMode, macros)
      if (!html) continue
      renderedMathSpans.push(span)
      decos.push(
        Decoration.replace({
          widget: new OutlineMathWidget(html, span.displayMode, span.tex),
        }).range(span.from, span.to),
      )
    }

    if (markdownInline) {
      // Mask math spans before Markdown parsing so `*` or `_` inside math
      // (e.g. `$a * b$`) never produces bogus `<em>` emphasis marks.
      const masked = maskMathSpans(body, renderedMathSpans)
      markdownLanguage.parser.parse(masked).iterate({
        enter({ name, from, to }) {
          if (name === 'StrongEmphasis' || name === 'Emphasis' || name === 'InlineCode') {
            decos.push(Decoration.mark({ class: 'tex-outline-' + name }).range(from, to))
          } else if (name === 'EmphasisMark' || name === 'CodeMark') {
            decos.push(hidden.range(from, to))
          }
        },
      })
    }
  }

  let prevRowJumpable = false
  let prevRowActive = false
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i)
    const { text } = line
    if (!text.trim()) {
      prevRowJumpable = false
      prevRowActive = false
      continue
    }
    if (/^ +\| /.test(text)) {
      const contClasses = [
        prevRowJumpable ? 'tex-outline-jumpable' : '',
        prevRowActive ? 'tex-outline-active' : '',
      ].filter(Boolean).join(' ')
      decos.push(Decoration.line({
        ...(contClasses ? { class: contClasses } : {}),
        attributes: hang(text.indexOf('|') + 2),
      }).range(line.from))
      continue
    }
    if (/^<!-- end #\w+ -->$/.test(text)) {
      prevRowJumpable = false
      prevRowActive = false
      continue
    }
    const row = /^( *)(#{1,4}|-) /.exec(text)
    if (!row) {
      prevRowJumpable = false
      prevRowActive = false
      continue
    }
    const heading = row[2] !== '-'
    const level = heading ? row[2].length : 5 + row[1].length / 2
    const id = token.exec(text)
    const lead = id?.[0].includes(' .lead')
    const cls = heading ? 'heading tex-outline-h' + level : level === 5 ? lead ? 'lead' : 'handle' : 'child'
    const isJumpable = Boolean(reading && id && jumpableIds?.has(id[1]))
    const isActive = activeRowLineNumber === i
    prevRowJumpable = isJumpable
    prevRowActive = isActive
    decos.push(Decoration.line({
      class: 'tex-outline-' + cls + (isJumpable ? ' tex-outline-jumpable' : '') + (isActive ? ' tex-outline-active' : ''),
      attributes: hang(reading && heading ? 0 : row[0].length),
    }).range(line.from))
    if (reading && heading) {
      decos.push(hidden.range(line.from, line.from + row[0].length))
    }
    // The fold ends and source spans refer to the original document. In
    // editable TeX, keep the caret on both sides of an ID distinguishable.
    if (id) {
      const idFrom = line.from + id.index
      const idTo = line.to
      if (!reading || !insideAnySpan(idFrom, idTo, renderedMathSpans)) {
        decos.push((reading ? hidden : anchor).range(idFrom, idTo))
      }
    }
  }

  return Decoration.set(decos, true)
}

const setActiveOutlineRow = StateEffect.define<number | null>()
const activeOutlineLineDeco = Decoration.line({ class: 'tex-outline-active' })

function buildActiveOutlineDecorations(doc: Text, lineNumber: number | null): DecorationSet {
  if (lineNumber == null || lineNumber < 1 || lineNumber > doc.lines) return Decoration.none
  const decos: Range<Decoration>[] = []
  decos.push(activeOutlineLineDeco.range(doc.line(lineNumber).from))
  for (let i = lineNumber + 1; i <= doc.lines; i++) {
    const next = doc.line(i)
    if (!/^ +\| /.test(next.text)) break
    decos.push(activeOutlineLineDeco.range(next.from))
  }
  return Decoration.set(decos, true)
}

// Track the passive active row in its own StateField so canvas scroll ticks
// only toggle one line class without re-running KaTeX or Markdown decorations.
const activeOutlineRowField = StateField.define<{ lineNumber: number | null; decos: DecorationSet }>({
  create: () => ({ lineNumber: null, decos: Decoration.none }),
  update(value, tr) {
    let lineNumber = value.lineNumber
    let changed = false
    for (const effect of tr.effects) {
      if (effect.is(setActiveOutlineRow) && effect.value !== lineNumber) {
        lineNumber = effect.value
        changed = true
      }
    }
    if (changed || (tr.docChanged && lineNumber != null)) {
      return { lineNumber, decos: buildActiveOutlineDecorations(tr.newDoc, lineNumber) }
    }
    return value
  },
  provide: field => EditorView.decorations.from(field, value => value.decos),
})

function makeVisualExtension(
  reading: boolean,
  markdownInline: boolean,
  macros: KatexMacroMap,
  jumpableIds?: ReadonlySet<string>,
) {
  const visualField = StateField.define<DecorationSet>({
    create: state => buildOutlineDecorations(state.doc, { reading, markdownInline, macros, jumpableIds }),
    update: (decos, tr) => (tr.docChanged ? buildOutlineDecorations(tr.newDoc, { reading, markdownInline, macros, jumpableIds }) : decos),
    provide: field => EditorView.decorations.from(field),
  })
  return [
    visualField,
    EditorView.contentAttributes.of({
      tabindex: '0',
      'aria-label': reading ? 'Outline' : 'Editable TeX outline',
    }),
  ]
}

export interface TexOutlineSnapshot {
  body: string
  source: string
  /** 1-based line number of `source` byte 0 inside the full file (`> 1` after a `.tex` preamble or section `Scope`). */
  sourceStartLine?: number
  spans: Record<string, [number, number]>
  sections: Array<{ value: string; rank: number; title: string }>
  meta: { project: string; file: string; expectedRevision: string | null; section: string | null; depth: number; lock: 'moves' | 'none' }
  /** Markdown, Quarto and live scratch files are read-only. */
  readOnly?: boolean
}

export function TexOutlineEdit({
  snapshot,
  draft,
  onChange,
  readOnly,
  reading = !!snapshot.readOnly,
  macros,
  canJump = false,
  canExplicitJump,
  activeSourceLine = null,
  onJumpLine,
  onClose,
}: {
  snapshot: TexOutlineSnapshot
  draft: string
  onChange: (value: string) => void
  readOnly: boolean
  reading?: boolean
  macros?: KatexMacroMap
  canJump?: boolean
  canExplicitJump?: boolean
  activeSourceLine?: number | null
  onJumpLine?: (sourceLine: number, options?: { explicit?: boolean; alternate?: boolean }) => void
  onClose: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const editing = useRef(new Compartment())
  const visuals = useRef(new Compartment())
  const body = useRef(draft)
  body.current = draft
  const readingRef = useRef(reading)
  readingRef.current = reading
  const canJumpRef = useRef(canJump)
  canJumpRef.current = canJump
  const resolvedExplicitJump = canExplicitJump ?? Object.keys(snapshot.spans).length > 0
  const canExplicitJumpRef = useRef(resolvedExplicitJump)
  canExplicitJumpRef.current = resolvedExplicitJump
  const onJumpLineRef = useRef(onJumpLine)
  onJumpLineRef.current = onJumpLine
  const pointerDownRef = useRef<{ id: number; x: number; y: number } | null>(null)
  const useVim = useSyncExternalStore(subscribeVimMode, getVimMode)
  const markdownInline = /\.(q?md)$/i.test(snapshot.meta.file)
  const jumpableIds = useMemo(
    () => (canJump || resolvedExplicitJump ? new Set(Object.keys(snapshot.spans)) : undefined),
    [canJump, resolvedExplicitJump, snapshot.spans],
  )

  useLayoutEffect(() => {
    const foldIndex = StateField.define({
      create: state => indexFolds(state.doc),
      update: (folds, tr) => (tr.docChanged ? indexFolds(tr.newDoc) : folds),
    })
    const editor = createOutlineEditor(host.current!, {
      doc: body.current,
      useVim,
      onChange,
      deckFormatting: false,
      extensions: [
        editing.current.of([]),
        foldIndex,
        activeOutlineRowField,
        visuals.current.of([]),
        foldService.of((state, from) => state.field(foldIndex).get(from) ?? null),
        foldGutter({ openText: '▾', closedText: '▸' }),
        keymap.of(foldKeymap),
        Prec.high(keymap.of([
          {
            key: 'Mod-Enter',
            run: v => {
              if ((!canJumpRef.current && !canExplicitJumpRef.current) || !onJumpLineRef.current) return false
              const lineNum = v.state.doc.lineAt(v.state.selection.main.head).number
              const sourceLine = outlineRowSourceLine(snapshot, v.state.doc, lineNum)
              if (sourceLine == null) return false
              onJumpLineRef.current(sourceLine, { explicit: true })
              return true
            },
          },
          {
            key: 'Enter',
            run: v => {
              if (!readingRef.current || (!canJumpRef.current && !canExplicitJumpRef.current) || !onJumpLineRef.current) return false
              const lineNum = v.state.doc.lineAt(v.state.selection.main.head).number
              const sourceLine = outlineRowSourceLine(snapshot, v.state.doc, lineNum)
              if (sourceLine == null) return false
              onJumpLineRef.current(sourceLine, { explicit: false })
              return true
            },
          },
        ])),
        EditorView.domEventHandlers({
          pointerdown(e, v) {
            const target = e.target as Element | null
            if (!e.isPrimary || e.button !== 0 || target?.closest('.cm-foldGutter, .cm-foldPlaceholder')) {
              pointerDownRef.current = null
              return false
            }
            pointerDownRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY }
            if ((e.metaKey || e.ctrlKey) && target?.closest('.cm-line')) {
              const pos = v.posAtCoords({ x: e.clientX, y: e.clientY })
              if (pos != null && outlineRowSourceLine(snapshot, v.state.doc, v.state.doc.lineAt(pos).number) != null) {
                e.preventDefault()
                return true
              }
            }
            return false
          },
          pointerup(e, v) {
            const down = pointerDownRef.current
            pointerDownRef.current = null
            if (!down || down.id !== e.pointerId) return false
            const explicit = Boolean(e.metaKey || e.ctrlKey)
            if (!onJumpLineRef.current) return false
            if (explicit ? (!canJumpRef.current && !canExplicitJumpRef.current) : (!canJumpRef.current && !canExplicitJumpRef.current)) return false
            if (!readingRef.current && !explicit) return false
            const target = e.target as Element | null
            if (target?.closest('.cm-foldGutter, .cm-foldPlaceholder')) return false
            if (!target?.closest('.cm-line')) return false
            if (Math.hypot(e.clientX - down.x, e.clientY - down.y) >= 6) return false
            if (!explicit) {
              const domSel = v.root instanceof Document ? v.root.getSelection() : window.getSelection()
              if ((domSel && !domSel.isCollapsed) || !v.state.selection.main.empty) return false
            }
            const pos = v.posAtCoords({ x: e.clientX, y: e.clientY })
            if (pos == null) return false
            const sourceLine = outlineRowSourceLine(snapshot, v.state.doc, v.state.doc.lineAt(pos).number)
            if (sourceLine == null) return false
            onJumpLineRef.current(sourceLine, { explicit, alternate: Boolean(e.shiftKey) })
            return explicit
          },
        }),
        hoverTooltip((v, pos) => {
          let line = v.state.doc.lineAt(pos)
          while (line.number > 1 && /^ +\| /.test(line.text)) line = v.state.doc.line(line.number - 1)
          const id = token.exec(line.text)?.[1]
          if (!id || !Object.hasOwn(snapshot.spans, id)) return null
          const span = snapshot.spans[id]
          return { pos, create: () => {
            const dom = document.createElement('pre')
            dom.className = 'tex-outline-raw'
            dom.textContent = snapshot.source.slice(...span)
            return { dom }
          } }
        }),
      ],
    })
    view.current = editor
    return () => { view.current = null; editor.destroy() }
  }, [snapshot, useVim, onChange, markdownInline])

  // Reconfigure read/edit permissions and visual decorations in place so
  // switching Read <-> Edit or receiving async preamble macros never destroys
  // the EditorView, scroll position, or folded sections.
  useLayoutEffect(() => {
    view.current?.dispatch({
      effects: editing.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    })
  }, [readOnly, snapshot, useVim])

  useLayoutEffect(() => {
    view.current?.dispatch({
      effects: visuals.current.reconfigure(makeVisualExtension(reading, markdownInline, macros ?? {}, jumpableIds)),
    })
  }, [reading, markdownInline, macros, jumpableIds, snapshot, useVim])

  useLayoutEffect(() => {
    const v = view.current
    if (!v) return
    const lineNumber = outlineRowLineForSourceLine(snapshot, v.state.doc, activeSourceLine)
    v.dispatch({ effects: setActiveOutlineRow.of(lineNumber) })
  }, [activeSourceLine, snapshot, useVim])

  useLayoutEffect(() => {
    const v = view.current
    if (v && v.state.doc.toString() !== draft) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: draft } })
  }, [draft])

  // The shared editor stops keydown at its content element. Let Vim see
  // Escape first in insert and visual mode, before it resets those flags.
  return <div className="tex-outline-editor" ref={host} onKeyDownCapture={e => {
    if (e.key !== 'Escape' || e.nativeEvent.isComposing || !view.current) return
    const vim = getCM(view.current)?.state.vim
    if (vim?.insertMode || vim?.visualMode) return
    e.preventDefault()
    e.stopPropagation()
    onClose()
  }} />
}
