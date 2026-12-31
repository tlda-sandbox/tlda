import type { EditorView } from '@codemirror/view'
import { parseMarkdownOutline } from '../../shared/md-outline-parser.mjs'
import { outlineSections, selectTexOutline } from '../../shared/tex-outline-parser.mjs'
import { outlineNodeVisible, parseTexOutline, type TexOutlineRoot, type TexOutlineHeading } from '../../shared/tex-outline.mjs'
import type { OutlineMathSpan } from '../texOutlineMath'
import { replaceFolds, type FoldDepth } from './source-editor-fold'

export interface PaperSection { value: string; title: string; rank: number }

/** The source with comments and verbatim text blanked, every offset kept. */
function readable(source: string) {
  return source
    .replace(/\\begin\{(verbatim\*?|lstlisting|comment)\}[\s\S]*?\\end\{\1\}/g, text => text.replace(/[^\n]/g, ' '))
    .replace(/(^|[^\\])((?:\\\\)*)(%[^\n]*)/g, (_, before, slashes, comment) => before + slashes + ' '.repeat(comment.length))
}

const MATH = /\\[\\$]|\$\$([\s\S]+?)\$\$|\$((?:\\[\s\S]|[^$\\])+?)\$|\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]|\\begin\{(equation|align|alignat|gather|multline|eqnarray|displaymath|math)(\*?)\}([\s\S]*?)\\end\{\5\6\}/g
// KaTeX numbers these itself; the paper's own number is not known here.
const DISPLAY: Record<string, string> = { align: 'aligned', eqnarray: 'aligned', gather: 'gathered', multline: 'gathered' }

/** The math in a TeX file. A paragraph break inside means the `$` was never closed. */
export function texMathSpans(source: string): OutlineMathSpan[] {
  const spans: OutlineMathSpan[] = []
  for (const match of readable(source).matchAll(MATH)) {
    const [text, dollars, dollar, paren, bracket, env, , body] = match
    const from = match.index, to = from + text.length
    let tex = (dollars ?? dollar ?? paren ?? bracket ?? body)?.trim()
    if (!tex || /\n\s*\n/.test(tex)) continue
    tex = tex.replace(/\\label\s*\{[^{}]*\}/g, '').replace(/\\(?:nonumber|notag)(?![a-zA-Z])/g, '').trim()
    // Its column count is an argument, which no other display has.
    if (env === 'alignat') tex = '\\begin{alignedat}' + tex + '\\end{alignedat}'
    else if (env && DISPLAY[env]) tex = `\\begin{${DISPLAY[env]}}${tex}\\end{${DISPLAY[env]}}`
    spans.push({ from, to, tex, displayMode: dollars !== undefined || bracket !== undefined || (env !== undefined && env !== 'math') })
  }
  return spans
}

export interface TexInput { from: number; to: number; path: string }

/** Each file this one brings in, in the part that is printed. */
export function texInputs(source: string): TexInput[] {
  const text = readable(source)
  const start = Math.max(0, text.indexOf('\\begin{document}'))
  return [...text.matchAll(/\\(?:input|include|subfile)\s*\{([^{}]+)\}/g)]
    .filter(match => match.index >= start)
    .map(match => ({ from: match.index, to: match.index + match[0].length, path: match[1].trim() }))
}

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
  // A file brought in is a row at every depth: it is where the rest of the paper is.
  if (/\.tex$/i.test(file)) for (const input of texInputs(source)) {
    const at = ranges.findIndex(range => range.from < input.to && range.to > input.from)
    if (at < 0 || input.from < root.start || input.to > root.end) continue
    const { from, to } = ranges[at]
    const lineStart = source.lastIndexOf('\n', input.from - 1), lineEnd = source.indexOf('\n', input.to)
    ranges.splice(at, 1, ...[{ from, to: lineStart }, { from: lineEnd < 0 ? source.length : lineEnd, to }].filter(range => range.from < range.to))
  }
  const sections = outlineSections(tree) as PaperSection[]
  // A link can name a section by its title or label. The picker lists its value.
  const chosen = section ? (root.children[0] as TexOutlineHeading).id : ''
  const scope = section && (sections.find(({ value }) => value.replace(/^@+/, '') === chosen)?.value ?? section)
  return { ranges, start: root.start, end: root.end, sections, scope }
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
  return outline
}
