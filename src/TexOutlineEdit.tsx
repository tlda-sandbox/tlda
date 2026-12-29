import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { Compartment, EditorState, StateField, type Range, type Text } from '@codemirror/state'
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
  },
): DecorationSet {
  const { reading, markdownInline, macros = {} } = options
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

  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i)
    const { text } = line
    if (!text.trim()) continue
    if (/^ +\| /.test(text)) {
      decos.push(Decoration.line({ attributes: hang(text.indexOf('|') + 2) }).range(line.from))
      continue
    }
    if (/^<!-- end #\w+ -->$/.test(text)) continue
    const row = /^( *)(#{1,4}|-) /.exec(text)
    if (!row) continue
    const heading = row[2] !== '-'
    const level = heading ? row[2].length : 5 + row[1].length / 2
    const id = token.exec(text)
    const lead = id?.[0].includes(' .lead')
    const cls = heading ? 'heading tex-outline-h' + level : level === 5 ? lead ? 'lead' : 'handle' : 'child'
    decos.push(Decoration.line({
      class: 'tex-outline-' + cls,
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

function makeVisualExtension(reading: boolean, markdownInline: boolean, macros: KatexMacroMap) {
  const visualField = StateField.define<DecorationSet>({
    create: state => buildOutlineDecorations(state.doc, { reading, markdownInline, macros }),
    update: (decos, tr) => (tr.docChanged ? buildOutlineDecorations(tr.newDoc, { reading, markdownInline, macros }) : decos),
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
  onClose,
}: {
  snapshot: TexOutlineSnapshot
  draft: string
  onChange: (value: string) => void
  readOnly: boolean
  reading?: boolean
  macros?: KatexMacroMap
  onClose: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const editing = useRef(new Compartment())
  const visuals = useRef(new Compartment())
  const body = useRef(draft)
  body.current = draft
  const useVim = useSyncExternalStore(subscribeVimMode, getVimMode)
  const markdownInline = /\.(q?md)$/i.test(snapshot.meta.file)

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
        visuals.current.of([]),
        foldService.of((state, from) => state.field(foldIndex).get(from) ?? null),
        foldGutter({ openText: '▾', closedText: '▸' }),
        keymap.of(foldKeymap),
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
      effects: visuals.current.reconfigure(makeVisualExtension(reading, markdownInline, macros ?? {})),
    })
  }, [reading, markdownInline, macros, snapshot, useVim])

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
