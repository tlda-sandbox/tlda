/**
 * How long a TeX document is on paper: its printed pages, and how much of a
 * page each section takes.
 *
 * Measured on the exported PDF, not on the reader's pages. The reader shows a
 * DVI, where microtype cannot stretch the font, so the same source can run
 * longer there than in print.
 *
 * Headings are found in the source and placed by the SyncTeX of the PDF
 * compile, so a heading in a branch TeX did not take has no place and is left
 * out. A length runs from the heading to the next one of its own or a higher
 * rank, in pages of text; a float counts where TeX put it.
 */
import { readFileSync } from 'node:fs'
import { posix, relative, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { pageText } from '../../scripts/synctex-page.mjs'
import { readTexArgument } from '../../shared/tex-outline-parser.mjs'

const RANKS = { part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4 }
const TAG = 'tlda-print-geometry:'

/**
 * Put before the document class; makes the log state the text block. Asked at
 * the first page, since a class can turn to two columns inside the document.
 */
export const PRINT_GEOMETRY_TEX = '\\AddToHook{shipout/firstpage}{\\typeout{'
  + `${TAG}\\the\\voffset,\\the\\topmargin,\\the\\headheight,\\the\\headsep,\\the\\textheight,`
  + '\\the\\hoffset,\\the\\oddsidemargin,\\the\\textwidth,\\the\\columnwidth,\\the\\columnsep}}'

/** The text block in points from the page's top left corner, or null. */
export function parsePrintGeometry(log) {
  const at = log.lastIndexOf(TAG)
  if (at < 0) return null
  // The log wraps at 79 characters, in the middle of a number if need be.
  const values = log.slice(at + TAG.length, at + 400).replace(/\n/g, '').match(/-?\d+(?:\.\d+)?(?=pt)/g)?.slice(0, 10).map(Number)
  if (values?.length !== 10) return null
  const [voffset, topmargin, headheight, headsep, height, hoffset, side, width, columnWidth, columnSep] = values
  return { top: 72.27 + voffset + topmargin + headheight + headsep, height, left: 72.27 + hoffset + side, width, columnWidth, columnSep }
}

function plainTitle(text) {
  let title = text.replace(/\\label\s*\{[^{}]*\}/g, '')
  for (let at; (at = title.indexOf('\\texorpdfstring')) >= 0;) {
    const printed = readTexArgument(title, at + 15, '{', '}')
    const bookmark = printed && readTexArgument(title, printed.end, '{', '}')
    if (!bookmark) break
    title = title.slice(0, at) + printed.text + title.slice(bookmark.end)
  }
  return title.replace(/\s+/g, ' ').trim()
}

function uncommented(source) {
  return source.replace(/(^|[^\\])%[^\n]*/g, (found, before) => before + ' '.repeat(found.length - before.length))
}

/** Headings, \appendix and the bibliography, in the order the document reads them. */
export function documentHeadings(mainFile, readSource) {
  const found = []
  const open = new Set()
  const visit = file => {
    if (open.has(file)) return
    const raw = readSource(file)
    if (raw == null) return
    open.add(file)
    const source = uncommented(raw)
    const lineAt = offset => source.slice(0, offset).split('\n').length
    const command = /\\(?:(part|chapter|section|subsection|subsubsection)(\*?)(?![A-Za-z])|(input|include|subfile)\s*\{([^{}]+)\}|(appendix)(?![A-Za-z])|begin\{(appendix|appendices)\}|(bibliography\s*\{|printbibliography(?![A-Za-z])|begin\{thebibliography\})|(end\{document\}))/g
    for (let m; (m = command.exec(source));) {
      if (m[8]) break
      if (m[3]) {
        const name = m[4].trim()
        const path = /\.\w+$/.test(name) ? name : `${name}.tex`
        // TeX looks beside the main file; a subfile may name its own neighbour.
        const candidates = [posix.join(posix.dirname(mainFile), path), posix.join(posix.dirname(file), path)]
        visit(candidates.find(candidate => readSource(candidate) != null) ?? candidates[0])
      } else if (m[1]) {
        const short = readTexArgument(source, command.lastIndex, '[', ']')
        const title = readTexArgument(source, short?.end ?? command.lastIndex, '{', '}')
        if (!title) continue
        const label = /^\s*\\label\s*\{([^{}]*)\}/.exec(source.slice(title.end))
        found.push({ kind: 'heading', rank: RANKS[m[1]], title: plainTitle(title.text), label: label?.[1] ?? null, file, line: lineAt(m.index), endLine: lineAt(title.end) })
        command.lastIndex = title.end
      } else if (m[5] || m[6]) found.push({ kind: 'appendix' })
      else if (m[7]) found.push({ kind: 'bibliography', file, line: lineAt(m.index), endLine: lineAt(m.index) })
    }
    open.delete(file)
  }
  visit(mainFile)
  return found
}

/** Where each source line is first printed, and what each page holds. */
export function printedPositions(synctexPath) {
  const inputs = new Map(), lines = new Map(), pages = []
  let unit = 1, magnification = 1000, page = 0, content = []
  for (const line of gunzipSync(readFileSync(synctexPath)).toString('latin1').split('\n')) {
    if (line.startsWith('Input:')) {
      const match = /^Input:(\d+):(.+)$/.exec(line)
      if (match) inputs.set(Number(match[1]), resolve(Buffer.from(match[2], 'latin1').toString('utf8')))
    } else if (line.startsWith('Unit:')) unit = Number(line.slice(5)) || 1
    else if (line.startsWith('Magnification:')) magnification = Number(line.slice(14)) || 1000
    else if (line[0] === '{') { page = Number(line.slice(1)); content = [] }
    else if (line[0] === '}') {
      const scale = unit * magnification / 1000 / 65536
      const records = pageText(content).map(r => ({ ...r, page, x: r.x * scale, y: r.y * scale }))
      pages[page - 1] = records
      for (const record of records) {
        const path = inputs.get(record.input)
        if (!path || record.line < 1) continue
        if (!lines.has(path)) lines.set(path, new Map())
        const known = lines.get(path).get(record.line)
        if (!known || (known.borrowed && !record.borrowed)) lines.get(path).set(record.line, record)
      }
      page = 0
    } else if (page) content.push(line)
  }
  return { lines, pages }
}

const round = value => Math.round(value * 100) / 100

export function measurePrintedLength({ synctexPath, log, srcDir, mainFile, pages, readSource }) {
  const geometry = parsePrintGeometry(log)
  if (!geometry) throw new Error('the PDF log does not state the page geometry')
  const { lines, pages: printed } = printedPositions(synctexPath)
  const { top, height, left, width, columnWidth, columnSep } = geometry
  const second = left + columnWidth + columnSep
  // A paper in two columns can set its appendix in one, so each page is asked.
  const twoColumns = printed.map(records => columnWidth < 0.6 * width
    && new Set((records ?? []).filter(r => r.type === '(' && Math.abs(r.x - second) < 0.1).map(r => Math.round(r.y))).size > 1)
  const down = y => Math.min(1, Math.max(0, (y - top) / height))
  const place = record => {
    const column = twoColumns[record.page - 1] && record.x > second - columnSep ? 1 : 0
    const columns = twoColumns[record.page - 1] ? 2 : 1
    // From the top of the heading's line; the record is at its baseline.
    return { page: record.page, at: record.page - 1 + (column + down(record.y - 12)) / columns }
  }
  const find = ({ file, line, endLine }) => {
    const held = lines.get(resolve(srcDir, file))
    const candidates = []
    for (let n = line; held && n <= endLine; n++) if (held.has(n)) candidates.push(held.get(n))
    const own = candidates.filter(record => !record.borrowed)
    return (own.length ? own : candidates)[0] ?? null
  }
  const bibliography = () => {
    for (const [path, held] of lines) {
      if (path.endsWith('.bbl')) return [...held.values()].reduce((a, b) => (place(b).at < place(a).at ? b : a))
    }
    return null
  }

  let appendix = false
  const parts = []
  for (const item of documentHeadings(mainFile, readSource)) {
    if (item.kind === 'appendix') { appendix = true; continue }
    // A \\bibliography in each branch of a conditional is still one list.
    if (item.kind === 'bibliography' && parts.some(part => part.kind === 'references')) continue
    const record = item.kind === 'bibliography' ? bibliography() ?? find(item) : find(item)
    if (!record) continue
    if (item.kind === 'bibliography') parts.push({ title: 'References', kind: 'references', rank: 0, ...place(record) })
    else parts.push({ title: item.title, kind: appendix ? 'appendix' : 'body', rank: item.rank, label: item.label, file: item.file, line: item.line, ...place(record) })
  }
  parts.sort((a, b) => a.at - b.at)

  const last = (printed.at(-1) ?? []).filter(record => record.y <= top + height + 2)
  const end = last.length ? Math.max(...last.map(record => place({ ...record, y: record.y + 12 }).at)) : pages
  const sections = parts.map(({ at, ...part }, i) => {
    const next = parts.slice(i + 1).find(other => other.rank <= part.rank || other.kind !== part.kind)
    return { ...part, length: round((next?.at ?? end) - at) }
  })
  const before = parts.find(part => part.kind !== 'body')?.at ?? end
  return { pages, bodyLength: round(before), length: round(end), columns: columnWidth < 0.6 * width ? 2 : 1, sections }
}

export function sourceReader(srcDir) {
  const held = new Map()
  return file => {
    const path = resolve(srcDir, file)
    if (relative(srcDir, path).startsWith('..')) return null
    if (!held.has(path)) {
      try { held.set(path, readFileSync(path, 'utf8')) } catch { held.set(path, null) } // not in the project: TeX found it elsewhere or not at all
    }
    return held.get(path)
  }
}
