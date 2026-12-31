import { foldedRanges } from '@codemirror/language'
import { Facet, Prec, type EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { CodeMirror, Vim } from '@replit/codemirror-vim'

const wholeRows = Facet.define<boolean, boolean>({ combine: values => values.some(Boolean) })

/** The last line of the row a line starts: the line itself, or the end of what is folded under it. */
export function rowEnd(state: EditorState, number: number) {
  let line = state.doc.line(number)
  for (;;) {
    let end = line.to
    foldedRanges(state).between(line.from, line.to, (from, to) => { if (from >= line.from && from <= line.to) end = Math.max(end, to) })
    if (end <= line.to) return line
    line = state.doc.lineAt(end)
  }
}

// An operator takes a closed fold whole, as Vim's own does.
Vim.defineMotion('expandToLine', (cm: any, head: any, args: any) => {
  const state: EditorState = cm.cm6.state
  let last = head.line
  for (let left = args.repeat; left > 0; left--) {
    if (state.facet(wholeRows)) last = rowEnd(state, last + 1).number - 1
    if (left > 1) last++
    if (last >= state.doc.lines - 1) break
  }
  return new CodeMirror.Pos(last, Infinity)
})

/** In an outline, cutting or copying a row takes what is folded under it, and it pastes back as a row. */
export function cutWholeRows(): Extension {
  let copied = ''
  function take(view: EditorView, event: ClipboardEvent, cut: boolean) {
    const { state } = view
    const { main, ranges } = state.selection
    if (!main.empty || ranges.length > 1 || !event.clipboardData) return false
    const line = state.doc.lineAt(main.head), last = rowEnd(state, line.number)
    if (last.number === line.number) return false
    event.preventDefault()
    const to = Math.min(state.doc.length, last.to + 1)
    copied = state.sliceDoc(line.from, last.to) + state.lineBreak
    event.clipboardData.setData('text/plain', copied)
    if (cut && !state.readOnly) view.dispatch({ changes: { from: line.from, to }, userEvent: 'delete.cut', scrollIntoView: true })
    return true
  }
  return [wholeRows.of(true), Prec.highest(EditorView.domEventHandlers({
    cut: (event, view) => take(view, event, true),
    copy: (event, view) => take(view, event, false),
    paste(event, view) {
      const { state } = view
      const text = event.clipboardData?.getData('text/plain')
      if (!text || text !== copied || !state.selection.main.empty || state.readOnly) return false
      event.preventDefault()
      const { from } = state.doc.lineAt(state.selection.main.head)
      view.dispatch({ changes: { from, insert: text }, selection: { anchor: from }, userEvent: 'input.paste', scrollIntoView: true })
      return true
    },
  }))]
}
