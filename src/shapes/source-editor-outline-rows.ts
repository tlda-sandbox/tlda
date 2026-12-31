import { EditorSelection, EditorState, StateEffect, StateField, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import { foldedRanges } from '@codemirror/language'
import 'katex/dist/katex.min.css'
import { findOutlineMathSpans, renderOutlineMathHtml, type KatexMacroMap, type OutlineMathSpan } from '../texOutlineMath'
import { markdownMarkup, texInputs, texMarkup, texMathSpans, type OutlineMarkup, type OutlineTitle, type TexInput } from './source-editor-paper-outline'

/** An `\input` line's file, and that file's own title once it has been read. */
export interface OutlineInput { file: string; title: string }

interface OutlineRowsOptions {
  file: string
  macros: KatexMacroMap
  /** What an `\input` names, or null while it is not known. */
  input: (path: string) => OutlineInput | null
  open: (file: string) => void
}

/** Titles of included files have arrived: draw the rows again. */
export const outlineRowsChanged = StateEffect.define<null>()
/** The outline has just been opened at a row. Nothing is being edited until the person moves or types. */
export const outlineOpened = StateEffect.define<null>()

function drawMath(into: HTMLElement, tex: string, display: boolean, macros: KatexMacroMap) {
  const html = renderOutlineMathHtml(tex, display, macros)
  if (html === null) into.textContent = tex
  else into.innerHTML = html
}

class MathWidget extends WidgetType {
  readonly span: OutlineMathSpan
  readonly macros: KatexMacroMap
  constructor(span: OutlineMathSpan, macros: KatexMacroMap) { super(); this.span = span; this.macros = macros }
  eq(other: MathWidget) {
    return other.span.tex === this.span.tex && other.span.displayMode === this.span.displayMode && other.macros === this.macros
  }
  toDOM() {
    const el = document.createElement('span')
    el.className = this.span.displayMode ? 'cm-outline-math cm-outline-math-display' : 'cm-outline-math'
    drawMath(el, this.span.tex, this.span.displayMode, this.macros)
    return el
  }
  // A press puts the cursor there, which shows the source.
  ignoreEvent() { return false }
}

class InputWidget extends WidgetType {
  readonly input: OutlineInput
  readonly options: OutlineRowsOptions
  constructor(input: OutlineInput, options: OutlineRowsOptions) { super(); this.input = input; this.options = options }
  eq(other: InputWidget) {
    return other.input.file === this.input.file && other.input.title === this.input.title && other.options === this.options
  }
  toDOM() {
    const el = document.createElement('a')
    el.className = 'cm-outline-input'
    el.title = this.input.file
    let last = 0
    for (const span of texMathSpans(this.input.title)) {
      el.append(this.input.title.slice(last, span.from))
      drawMath(el.appendChild(document.createElement('span')), span.tex, false, this.options.macros)
      last = span.to
    }
    el.append(this.input.title.slice(last))
    el.addEventListener('mousedown', event => event.preventDefault())
    el.addEventListener('click', event => { event.preventDefault(); this.options.open(this.input.file) })
    return el
  }
  ignoreEvent() { return true }
}

class NameWidget extends WidgetType {
  readonly text: string
  constructor(text: string) { super(); this.text = text }
  eq(other: NameWidget) { return other.text === this.text }
  toDOM() {
    const el = document.createElement('span')
    el.className = 'cm-outline-name'
    el.textContent = this.text
    return el
  }
  ignoreEvent() { return false }
}

interface Found { math: OutlineMathSpan[]; inputs: TexInput[]; markup: OutlineMarkup[]; titles: OutlineTitle[] }
interface Rows extends Found { opened: boolean; decorations: DecorationSet }

/**
 * Outline for a paper is its text, folded and clean: math is drawn, headings and
 * theorems go by their names, and labels are left out. The row the cursor is in
 * shows its source. An `\input` is a row with the title of the file it brings in,
 * which opens that file's outline; it is edited in Raw.
 */
export function paperOutlineRows(options: OutlineRowsOptions): Extension {
  const tex = /\.tex$/i.test(options.file)
  const scan = (state: EditorState): Found => {
    const source = state.doc.toString()
    const math = tex ? texMathSpans(source) : findOutlineMathSpans(source)
    const { markup, titles } = tex ? texMarkup(source) : markdownMarkup(source)
    let next = 0
    return {
      math, titles, inputs: tex ? texInputs(source) : [],
      // What a drawn formula covers is already out of sight.
      markup: markup.filter(({ from, to }) => {
        while (next < math.length && math[next].to <= from) next++
        return next >= math.length || math[next].from >= to
      }),
    }
  }
  function draw(state: EditorState, { math, inputs, markup, titles }: Found, opened: boolean): DecorationSet {
    const beingEdited = (from: number, to: number) => !opened && state.selection.ranges.some(range =>
      state.doc.lineAt(range.from).from <= to && state.doc.lineAt(range.to).to >= from)
    const folds: Array<{ from: number; to: number }> = []
    foldedRanges(state).between(0, state.doc.length, (from, to) => { folds.push({ from, to }) })
    const folded = (from: number, to: number) => folds.some(fold => fold.from < to && fold.to > from)
    const ranges: Range<Decoration>[] = []
    for (const span of math) {
      if (beingEdited(span.from, span.to) || folded(span.from, span.to)) continue
      ranges.push(Decoration.replace({ widget: new MathWidget(span, options.macros) }).range(span.from, span.to))
    }
    for (const { from, to, text } of markup) {
      if (beingEdited(from, to) || folded(from, to)) continue
      ranges.push(Decoration.replace(text ? { widget: new NameWidget(text) } : {}).range(from, to))
    }
    for (const { from, to, rank } of titles) {
      if (folded(from, to)) continue
      // The size stays while the row shows its source, so the rows under it do too.
      ranges.push(Decoration.line({ class: `cm-outline-title cm-outline-title-${Math.min(rank, 4)}` }).range(state.doc.lineAt(from).from))
      if (from < to) ranges.push(Decoration.mark({ class: 'cm-outline-name' }).range(from, to))
    }
    for (const { from, to, path } of inputs) {
      const input = options.input(path)
      if (!input || folded(from, to)) continue
      ranges.push(Decoration.replace({ widget: new InputWidget(input, options) }).range(from, to))
    }
    return Decoration.set(ranges, true)
  }
  const rows = StateField.define<Rows>({
    create(state) {
      const found = scan(state)
      return { ...found, opened: true, decorations: draw(state, found, true) }
    },
    update(value, tr) {
      const found = tr.docChanged ? scan(tr.state) : value
      const opened = tr.effects.some(effect => effect.is(outlineOpened)) || value.opened && !tr.docChanged && !tr.selection
      if (!tr.docChanged && !tr.selection && opened === value.opened && foldedRanges(tr.state) === foldedRanges(tr.startState)
        && !tr.effects.some(effect => effect.is(outlineRowsChanged))) return value
      return { ...found, opened, decorations: draw(tr.state, found, opened) }
    },
    provide: field => EditorView.decorations.from(field, value => value.decorations),
  })
  // Rows are selected by what they show. A selection that stops where a row
  // starts must not take the hidden start of its heading along.
  const wholeRowSelections = EditorState.transactionFilter.of(tr => {
    if (!tr.selection || tr.docChanged) return tr
    const { doc } = tr.startState, { markup } = tr.startState.field(rows), { main } = tr.newSelection
    if (main.empty || tr.newSelection.ranges.length > 1 || doc.lineAt(main.from).number === doc.lineAt(main.to).number) return tr
    const settle = (pos: number) => {
      const line = doc.lineAt(pos)
      const hides = (from: number, to: number) => from < to && markup.some(mark => mark.from <= from && mark.to >= to)
      return hides(line.from, pos) ? line.from : hides(pos, line.to) ? line.to : pos
    }
    const anchor = settle(main.anchor), head = settle(main.head)
    return anchor === main.anchor && head === main.head ? tr
      : [tr, { selection: EditorSelection.single(anchor, head), sequential: true }]
  })
  return [rows, wholeRowSelections]
}
