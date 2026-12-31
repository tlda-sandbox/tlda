import type { EditorView } from '@codemirror/view'
import { parseMarkdownOutline } from '../../shared/md-outline-parser.mjs'
import { outlineSections, selectTexOutline } from '../../shared/tex-outline-parser.mjs'
import { outlineNodeVisible, parseTexOutline, type TexOutlineRoot, type TexOutlineHeading } from '../../shared/tex-outline.mjs'
import { replaceFolds, type FoldDepth } from './source-editor-fold'

export interface PaperSection { value: string; title: string; rank: number }

// Parse the current buffer, including uncommitted edits. The outline tools
// and CodeMirror both use UTF-16 offsets into this exact string.
export function paperOutline(source: string, file: string, depth: FoldDepth, section = '') {
  const tree = /\.tex$/i.test(file) ? parseTexOutline(source) : parseMarkdownOutline(source)
  const root: TexOutlineRoot = selectTexOutline(tree, section)
  const ranges: Array<{ from: number; to: number }> = []
  function hide(from: number, to: number) {
    if (from < to) ranges.push({ from, to })
  }
  function walk(parent: TexOutlineRoot | TexOutlineHeading, start: number) {
    let last = start
    for (const node of parent.children) {
      if (!outlineNodeVisible(node, depth)) {
        const prev = ranges.at(-1)
        // One ellipsis after the heading for a whole run of hidden paragraphs.
        if (prev && prev.to === last) prev.to = node.end
        else hide(last, node.end)
      } else if (node.kind === 'paragraph') {
        const lead = node.handle ?? node.children[0]
        if (depth === 3 && lead) hide(lead.end, node.end)
      } else {
        walk(node, node.openEnd)
      }
      last = node.end
    }
  }
  hide(0, source[root.start - 1] === '\n' ? root.start - 1 : root.start)
  walk(root, root.start)
  hide(root.end, source.length)
  return { ranges, start: root.start, end: root.end, sections: outlineSections(tree) as PaperSection[] }
}

export function foldPaper(view: EditorView, file: string, depth: FoldDepth, section: string) {
  const outline = paperOutline(view.state.doc.toString(), file, depth, section)
  const { main } = view.state.selection
  if (section && (main.head < outline.start || main.head > outline.end)) {
    view.dispatch({ selection: { anchor: outline.start } })
  }
  const selection = view.state.selection
  replaceFolds(view, outline.ranges.filter(({ from, to }) =>
    selection.ranges.every(range => range.empty || range.to <= from || range.from >= to)))
  return outline.sections
}
