import type { EditorView } from '@codemirror/view'
import { parseMarkdownOutline } from '../../shared/md-outline-parser.mjs'
import { outlineSections, readTexArgument, selectTexOutline } from '../../shared/tex-outline-parser.mjs'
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

/** Runs of lines that are only comments, from the end of the line above. An `% outline:` line names a paragraph and stays. */
function commentedOut(source: string) {
  const plain = readable(source).split('\n'), runs: Array<{ from: number; to: number }> = []
  let at = 0, run: { from: number; to: number } | null = null
  source.split('\n').forEach((line, index) => {
    const end = at + line.length
    if (/^\s*%(?!\s*outline:)/.test(line) && !plain[index].trim()) {
      if (run) run.to = end
      else runs.push(run = { from: Math.max(0, at - 1), to: end })
    } else if (line.trim()) run = null
    at = end + 1
  })
  return runs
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

/** Markup an outline row reads better without: hidden, or shown as `text`. */
export interface OutlineMarkup { from: number; to: number; text?: string }
export interface OutlineTitle { from: number; to: number; rank: number }

const HEADINGS = ['section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph']
const LISTS = /^(?:itemize|enumerate|description)$/
const NAMES: Array<[RegExp, string]> = [
  [/^(?:thm|theorem)/, 'Theorem'], [/^lem/, 'Lemma'], [/^prop/, 'Proposition'], [/^cor/, 'Corollary'],
  [/^(?:def|defn)/, 'Definition'], [/^(?:rem|rmk)/, 'Remark'], [/^(?:ex|example)$/, 'Example'], [/^(?:ass|assum)/, 'Assumption'],
  [/^conj/, 'Conjecture'], [/^claim/, 'Claim'], [/^(?:proof|pf)$/, 'Proof'], [/^abstract$/, 'Abstract'],
  [/^figure$/, 'Figure'], [/^table$/, 'Table'],
]

/** A TeX file's markup, found without needing every environment closed: the writer may be in the middle of one. */
export function texMarkup(source: string): { markup: OutlineMarkup[]; titles: OutlineTitle[] } {
  const text = readable(source)
  const markup: OutlineMarkup[] = [], titles: OutlineTitle[] = []
  for (const match of text.matchAll(/\\([a-z]+)(\*?)/g)) {
    const from = match.index, end = from + match[0].length, name = match[1]
    const rank = HEADINGS.indexOf(name) + 1
    if (rank) {
      const short = readTexArgument(text, end, '[', ']')
      const title = readTexArgument(text, short?.end ?? end, '{', '}')
      if (!title) continue
      markup.push({ from, to: title.start + 1 }, { from: title.end - 1, to: title.end })
      titles.push({ from: title.start + 1, to: title.end - 1, rank })
    } else if (name === 'label') {
      const label = readTexArgument(text, end, '{', '}')
      if (label) markup.push({ from, to: label.end })
    } else if (name === 'item') markup.push({ from, to: end, text: '•' })
    else if (name === 'begin' || name === 'end') {
      const env = readTexArgument(text, end, '{', '}')
      if (!env) continue
      const plain = env.text.replace(/\*$/, '')
      const shown = NAMES.find(([pattern]) => pattern.test(plain))?.[1]
      if (!shown && !LISTS.test(plain)) continue
      const note = name === 'begin' ? readTexArgument(text, env.end, '[', ']') : null
      if (name === 'end' || !shown) markup.push({ from, to: env.end })
      else if (note && !/^(?:Figure|Table)$/.test(shown)) {
        markup.push({ from, to: note.start + 1, text: `${shown} (` }, { from: note.end - 1, to: note.end, text: ')' })
      } else markup.push({ from, to: note?.end ?? env.end, text: shown })
    }
  }
  return { markup, titles }
}

/** A Markdown file's headings, outside its front matter and code. */
export function markdownMarkup(source: string): { markup: OutlineMarkup[]; titles: OutlineTitle[] } {
  const markup: OutlineMarkup[] = [], titles: OutlineTitle[] = []
  let at = 0, fence = '', front = /^---\s*\n/.test(source)
  for (const line of source.split('\n')) {
    const from = at
    at += line.length + 1
    if (front) { if (from && /^(?:---|\.\.\.)\s*$/.test(line)) front = false; continue }
    const mark = /^\s*(```+|~~~+)/.exec(line)?.[1]
    if (fence) { if (mark?.startsWith(fence)) fence = ''; continue }
    if (mark) { fence = mark; continue }
    const heading = /^(#{1,6}\s+)(.*?)(\s+\{[^{}]*\})?\s*$/.exec(line)
    if (!heading) continue
    const title = from + heading[1].length, end = title + heading[2].length
    markup.push({ from, to: title })
    if (heading[3]) markup.push({ from: end, to: end + heading[3].length })
    titles.push({ from: title, to: end, rank: heading[1].trim().length })
  }
  return { markup, titles }
}

/** The one file this one is only a wrapper for: it brings that in, and says nothing itself. */
export function onlyInput(source: string): string | null {
  const text = readable(source), inputs = texInputs(source)
  if (inputs.length !== 1) return null
  const start = text.indexOf('\\begin{document}'), end = text.indexOf('\\end{document}')
  let rest = text.slice(start < 0 ? 0 : start, end < 0 ? undefined : end)
  if (/\\(?:sub)*section|\\begin\{(?!document)/.test(rest)) return null
  // A command's own name and arguments are not something the file says.
  for (let last = ''; last !== rest;) { last = rest; rest = rest.replace(/\\[a-zA-Z@]+\*?|\[[^[\]]*\]|\{[^{}]*\}/g, ' ') }
  return /[a-zA-Z]{2,}/.test(rest) ? null : inputs[0].path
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
  if (/\.tex$/i.test(file)) {
    // Text that is commented out is nobody's row. It goes with the row above.
    const all = [...ranges, ...commentedOut(source).filter(({ from, to }) => from >= root.start && to <= root.end)].sort((a, b) => a.from - b.from)
    ranges.length = 0
    for (const range of all) {
      const last = ranges.at(-1)
      if (last && range.from <= last.to) last.to = Math.max(last.to, range.to)
      else ranges.push({ ...range })
    }
  }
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
