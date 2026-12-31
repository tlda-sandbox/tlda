import { EditorState, StateEffect, StateField, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import { foldedRanges } from '@codemirror/language'
import 'katex/dist/katex.min.css'
import { findOutlineMathSpans, renderOutlineMathHtml, type KatexMacroMap, type OutlineMathSpan } from '../texOutlineMath'
import { texInputs, texMathSpans, type TexInput } from './source-editor-paper-outline'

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

interface Rows { math: OutlineMathSpan[]; inputs: TexInput[]; decorations: DecorationSet }

/**
 * Outline for a paper is its text, folded. Math is drawn, and an `\input` is a
 * row with the title of the file it brings in, which opens that file's outline.
 * Math shows its source in the row the cursor is in. An `\input` is edited in Raw.
 */
export function paperOutlineRows(options: OutlineRowsOptions): Extension {
  const tex = /\.tex$/i.test(options.file)
  const scan = (state: EditorState) => {
    const source = state.doc.toString()
    return { math: tex ? texMathSpans(source) : findOutlineMathSpans(source), inputs: tex ? texInputs(source) : [] }
  }
  function draw(state: EditorState, { math, inputs }: Pick<Rows, 'math' | 'inputs'>): DecorationSet {
    const beingEdited = (from: number, to: number) => state.selection.ranges.some(range =>
      state.doc.lineAt(range.from).from <= to && state.doc.lineAt(range.to).to >= from)
    const folds: Array<{ from: number; to: number }> = []
    foldedRanges(state).between(0, state.doc.length, (from, to) => { folds.push({ from, to }) })
    const folded = (from: number, to: number) => folds.some(fold => fold.from < to && fold.to > from)
    const ranges: Range<Decoration>[] = []
    for (const span of math) {
      if (beingEdited(span.from, span.to) || folded(span.from, span.to)) continue
      ranges.push(Decoration.replace({ widget: new MathWidget(span, options.macros) }).range(span.from, span.to))
    }
    for (const { from, to, path } of inputs) {
      const input = options.input(path)
      if (!input || folded(from, to)) continue
      ranges.push(Decoration.replace({ widget: new InputWidget(input, options) }).range(from, to))
    }
    return Decoration.set(ranges, true)
  }
  return StateField.define<Rows>({
    create(state) {
      const found = scan(state)
      return { ...found, decorations: draw(state, found) }
    },
    update(value, tr) {
      const found = tr.docChanged ? scan(tr.state) : value
      if (!tr.docChanged && !tr.selection && foldedRanges(tr.state) === foldedRanges(tr.startState)
        && !tr.effects.some(effect => effect.is(outlineRowsChanged))) return value
      return { ...found, decorations: draw(tr.state, found) }
    },
    provide: field => EditorView.decorations.from(field, value => value.decorations),
  })
}
