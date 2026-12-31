import { foldedRanges } from '@codemirror/language'
import { Facet, Prec, type EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { CodeMirror, getCM, Vim } from '@replit/codemirror-vim'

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

/** The line whose row holds a line. */
function rowStart(state: EditorState, number: number) {
  let line = state.doc.line(Math.max(1, number))
  foldedRanges(state).between(line.from, line.from, (from, to) => { if (from < line.from && to >= line.from) line = state.doc.lineAt(from) })
  return line.number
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

function takeWholeRows(view: EditorView, vim: any) {
  const { anchor, head } = vim.sel
  const lower = head.line >= anchor.line ? head : anchor
  lower.line = rowEnd(view.state, lower.line + 1).number - 1
}

/** In an outline, cutting or copying a row takes what is folded under it, and it pastes back as a row. */
export function cutWholeRows(): Extension {
  let copied = ''
  function take(view: EditorView, event: ClipboardEvent, cut: boolean) {
    const { state } = view
    const { main, ranges } = state.selection
    if (ranges.length > 1 || !event.clipboardData) return false
    const line = state.doc.lineAt(main.from), end = state.doc.lineAt(main.to)
    // Part of a row is only that part. Whole rows can be selected up to the
    // start of the next one, or to the end of what the last one shows.
    if (!main.empty && (main.from !== line.from || (main.to !== end.from && main.to !== end.to))) return false
    const ending = !main.empty && main.to === end.from ? state.doc.lineAt(main.to - 1) : end
    const last = rowEnd(state, ending.number)
    if (main.empty ? last.number === line.number : last.to <= main.to) return false
    event.preventDefault()
    const to = Math.min(state.doc.length, last.to + 1)
    copied = state.sliceDoc(line.from, last.to) + state.lineBreak
    event.clipboardData.setData('text/plain', copied)
    if (cut && !state.readOnly) view.dispatch({ changes: { from: line.from, to }, userEvent: 'delete.cut', scrollIntoView: true })
    return true
  }
  return [wholeRows.of(true), EditorView.editorAttributes.of({ class: 'cm-outline-face' }), Prec.highest(EditorView.domEventHandlers({
    // Vim's operators work on its own selection. With V, that is whole rows.
    keydown(event, view) {
      const cm = getCM(view), vim = cm?.state.vim
      const typed = vim?.inputState?.keyBuffer.join('') ?? ''
      if (cm && vim && /^\d*$/.test(typed) && !vim.visualMode && !vim.insertMode && /^[jk]$/.test(event.key) && /^(?:delete|yank)$/.test(vim.inputState?.operator || '')) {
        // `d2j` is the same rows as `V2jd`.
        event.preventDefault()
        const operator = vim.inputState.operator === 'delete' ? 'd' : 'y', repeat = (vim.inputState.getRepeat() || 1) * (Number(typed) || 1)
        const { head: at } = cm.listSelections()[0]
        for (const key of ['<Esc>', 'V']) Vim.handleKey(cm, key, 'user')
        let line = at.line + 1
        for (let left = repeat; left > 0; left--) line = event.key === 'j' ? rowEnd(view.state, line).number + 1 : rowStart(view.state, line - 1)
        vim.sel.head = new CodeMirror.Pos(Math.max(1, Math.min(line, view.state.doc.lines)) - 1, 0)
        takeWholeRows(view, vim)
        Vim.handleKey(cm, operator, 'user')
        if (operator === 'y') cm.setCursor(at)
        return true
      }
      if (!vim?.visualLine || event.ctrlKey || event.metaKey || event.altKey || !/^[dxyDXY]$/.test(event.key)) return false
      takeWholeRows(view, vim)
      return false
    },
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
