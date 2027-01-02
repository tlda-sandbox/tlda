// The statements of a Quarto page, by the IDs the page gives them:
// `::: {#thm-bound}`, `[a claim inside a sentence]{#clm-rate}` and
// `$$ … $$ {#eq-sum}`. The same list as paperItems makes of a TeX paper
// (paper-lean-correspondence.mjs), which its Lean is joined to.
import path from 'node:path'
import { pageIdPlaces } from './markdown-deps.mjs'

const KINDS = { thm: 'claim', lem: 'claim', prp: 'claim', cor: 'claim', cnj: 'claim', clm: 'claim', def: 'definition', rem: 'remark', eq: 'equation' }
const NAMES = { thm: 'Theorem', lem: 'Lemma', prp: 'Proposition', cor: 'Corollary', cnj: 'Conjecture', def: 'Definition', rem: 'Remark', eq: 'Equation' }

/** Where the words with this ID are: in the brackets, the box or the equation just before it. */
function extent(content, { start, end }) {
  if (content[start - 1] === ']') {
    for (let at = start - 2, depth = 1; at >= 0; at--) {
      if (content[at - 1] === '\\') continue
      if (content[at] === ']') depth++
      else if (content[at] === '[' && --depth === 0) return { start: at + 1, end: start - 1 }
    }
    return null
  }
  const line = content.lastIndexOf('\n', start - 1) + 1
  if (/^\s*:::+\s*$/.test(content.slice(line, start))) {
    const from = content.indexOf('\n', end) + 1
    if (!from) return null
    let depth = 1, at = from
    for (const row of content.slice(from).split('\n')) {
      if (/^\s*:::+\s*$/.test(row) && --depth === 0) return { start: from, end: at }
      if (/^\s*:::+\s*\S/.test(row)) depth++
      at += row.length + 1
    }
    return { start: from, end: content.length }
  }
  const before = content.slice(0, start).trimEnd()
  if (before.endsWith('$$')) {
    const from = before.lastIndexOf('$$', before.length - 3)
    if (from >= 0) return { start: from, end: before.length }
  }
  return null
}

/** What somebody reads there: no link to the Lean, no headings, and spaces as one. */
const readWords = text => String(text)
  .replace(/\s*\[\([^()[\]]*\)\]\(#[^)\s]*\)/g, '')
  .replace(/\[([^[\]]*)\]\([^()\s]*\)/g, '$1')
  .replace(/^#+\s+.*$/gm, '').replace(/\s+/g, ' ').trim()
/** The same words, whether they are in brackets with an ID or not. */
const bare = text => readWords(text).replace(/\]\{[^{}]*[#.=][^{}]*\}/g, '').replace(/[[\]]/g, '')

export function quartoItems({ target, root, read }) {
  const items = [], skipped = []
  const visit = (file, stack) => {
    const content = read(file)
    if (typeof content !== 'string' || stack.includes(file)) return
    const places = [...pageIdPlaces(content).map(place => ({ ...place, at: place.start })),
      ...[...content.matchAll(/^\s*\{\{<\s*include\s+["']?([^"'\s>]+)["']?\s*>\}\}\s*$/gm)].map(match => ({ include: match[1], at: match.index }))].sort((a, b) => a.at - b.at)
    for (const place of places) {
      if (place.include) { visit(path.posix.normalize(path.posix.join(path.posix.dirname(file), place.include)), [...stack, file]); continue }
      const prefix = /^([a-z]+)-/.exec(place.id)?.[1], kind = KINDS[prefix]
      if (!kind || items.some(item => item.label === place.id)) continue
      const range = extent(content, place)
      if (!range) { skipped.push(place.id); continue }
      const lineOf = offset => content.slice(0, offset).split('\n').length
      // The words before it in the same paragraph are quoted with a claim, too, when it can't be read without them.
      const paragraph = Math.max(content.lastIndexOf('\n\n', range.start) + 2, 0), after = content.indexOf('\n\n', range.end)
      items.push({ target, label: place.id, kind, environment: null, offset: items.length, range: { start: items.length, end: items.length }, labelSource: { file, offset: place.start },
        body: kind === 'claim', envName: NAMES[prefix] || null, number: null, title: null, page: null, anchor: place.id,
        // A claim inside a sentence has no number: its name is its ID's.
        name: prefix === 'clm' ? place.id.slice(4).replace(/[-_]+/g, ' ').replace(/^./, letter => letter.toUpperCase()) : null,
        words: readWords(content.slice(range.start, range.end)), around: bare(content.slice(paragraph, after < 0 ? undefined : after)),
        cites: [...content.slice(range.start, range.end).matchAll(/@((?:thm|lem|prp|cor|cnj|clm|def|rem|eq)-[\w:.-]*\w)/g)].map(match => ({ label: match[1] })).filter(({ label }) => label !== place.id),
        file, line: lineOf(range.start), endLine: lineOf(range.end) })
    }
  }
  visit(root, [])
  return { target, root, items, prefixes: new Map(), foreignProofs: [], skipped }
}

/** Whether the page still says what it did when its Lean was matched to it: what a block quotes (`-- >`). Where those words say more than the
 * page, so that they can be read by themselves, the page's own are on lines of their own (`-- page:`), and the column shows the longer ones.
 * A quote can leave out words next to a displayed equation, so what is before, in and after one is looked for by itself. */
export function quotedWords(item, block) {
  const own = block.text.split('\n').flatMap((line, index) => { const words = /^\s*--\s*page:\s?(.*)$/.exec(line)?.[1]; return words === undefined ? [] : [{ quote: words, line: block.startLine + index }] })
  const read = lines => readWords(lines.map(({ quote }) => quote).join('\n'))
  const quotes = own.length ? own : block.quotes, said = read(quotes), words = own.length ? { words: read(block.quotes) } : {}
  const parts = bare(said).split('$$').map(part => part.trim().replace(/[.,:]$/, '').trim()).filter(Boolean)
  if (!parts.length) return { status: 'commentary', reason: 'This block quotes nothing.', changes: [] }
  const page = item.around.replace(/\$\$\s*/g, '$$$$')
  let at = 0
  const found = parts.every(part => {
    // Quoted alone, a claim starts with a capital letter that it may not have in its sentence.
    const other = part[0] === part[0].toUpperCase() ? part[0].toLowerCase() : part[0].toUpperCase()
    const places = [part, other + part.slice(1)].map(text => page.indexOf(text, at)).filter(place => place >= 0)
    at = Math.min(...places) + part.length
    return places.length > 0
  })
  return found ? { status: 'matched', reason: null, ...words, changes: [] }
    : { status: 'differs', reason: 'The page says something else than the Lean quotes.', ...words, changes: [{ quote: said, line: quotes[0].line, paperText: item.words, sourceLine: item.line, quoteChanges: [], paperChanges: [] }] }
}
