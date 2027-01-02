// The statements of a Quarto page, by the IDs the page gives them:
// `::: {#thm-bound}`, `[a claim inside a sentence]{#clm-rate}` and
// `$$ … $$ {#eq-sum}`. The same list as paperItems makes of a TeX paper
// (paper-lean-correspondence.mjs), which its Lean is joined to.
import path from 'node:path'
import { blankMarkdownNonProse, pageIdPlaces } from './markdown-deps.mjs'

const KINDS = { thm: 'claim', lem: 'claim', prp: 'claim', cor: 'claim', cnj: 'claim', clm: 'claim', def: 'definition', rem: 'remark', eq: 'equation' }
const NAMES = { thm: 'Theorem', lem: 'Lemma', prp: 'Proposition', cor: 'Corollary', cnj: 'Conjecture', def: 'Definition', rem: 'Remark', eq: 'Equation' }

/** Where the words with this ID are: in the brackets, the box or the equation just before it. */
function extent(content, blanked, { start, end }) {
  if (blanked[start - 1] === ']') {
    const prose = blanked.slice(0, start).replace(/\$\$[\s\S]*?\$\$|\$[^$\n]+\$/g, all => ' '.repeat(all.length))
    for (let at = start - 2, depth = 1; at >= 0; at--) {
      if (prose[at - 1] === '\\') continue
      if (prose[at] === ']') depth++
      else if (prose[at] === '[' && --depth === 0) return { start: at + 1, end: start - 1 }
    }
    return null
  }
  const line = blanked.lastIndexOf('\n', start - 1) + 1
  if (/^\s*:::+\s*$/.test(blanked.slice(line, start))) {
    const from = blanked.indexOf('\n', end) + 1
    if (!from) return null
    let depth = 1, at = from
    for (const row of blanked.slice(from).split('\n')) {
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

/** What somebody reads there: no link to the Lean, no headings, no IDs of something inside it, and spaces as one. */
const readWords = text => String(text)
  .replace(/\s*\[\([^()[\]]*\)\]\(#[^)\s]*\)/g, '')
  .replace(/\[([^[\]]*)\](?:\([^()\s]*\)|\{[^{}\n]*[#.=][^{}\n]*\})/g, '$1')
  .replace(/^#+\s+.*$/gm, '').replace(/\s+/g, ' ').replace(/ ?\$\$ ?/g, '$$$$').trim()

function resolveContainedInclude(fromFile, rawInclude) {
  const ref = String(rawInclude || '').trim().replace(/\\/g, '/')
  if (!ref || ref.startsWith('~/') || /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//')) return null
  const joined = ref.startsWith('/') ? ref.slice(1) : path.posix.join(path.posix.dirname(fromFile), ref)
  const normalized = path.posix.normalize(joined)
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) return null
  return normalized
}

export function quartoItems({ target, root, read }) {
  const items = [], skipped = []
  const visit = (file, stack) => {
    const content = read(file)
    if (typeof content !== 'string' || stack.includes(file)) return
    const blanked = blankMarkdownNonProse(content)
    const places = [...pageIdPlaces(content).map(place => ({ ...place, at: place.start })),
      ...[...blanked.matchAll(/^\s*\{\{<\s*include\s+["']?([^"'\s>]+)["']?\s*>\}\}\s*$/gm)].map(match => ({ include: match[1], at: match.index }))].sort((a, b) => a.at - b.at)
    for (const place of places) {
      if (place.include) {
        const next = resolveContainedInclude(file, place.include)
        if (next) visit(next, [...stack, file])
        continue
      }
      const prefix = /^([a-z]+)-/.exec(place.id)?.[1], kind = KINDS[prefix]
      if (!kind || items.some(item => item.label === place.id)) continue
      const range = extent(content, blanked, place)
      if (!range) { skipped.push(place.id); continue }
      const lineOf = offset => content.slice(0, offset).split('\n').length
      items.push({ target, label: place.id, kind, environment: null, offset: items.length, range: { start: items.length, end: items.length }, labelSource: { file, offset: place.start },
        body: kind === 'claim', envName: NAMES[prefix] || null, number: null, title: null, page: null, anchor: place.id,
        // A claim inside a sentence has no number: its name is its ID's.
        name: prefix === 'clm' ? place.id.slice(4).replace(/[-_]+/g, ' ').replace(/^./, letter => letter.toUpperCase()) : null,
        words: readWords(content.slice(range.start, range.end)),
        cites: [...content.slice(range.start, range.end).matchAll(/@((?:thm|lem|prp|cor|cnj|clm|def|rem|eq)-[\w:.-]*\w)/g)].map(match => ({ label: match[1] })).filter(({ label }) => label !== place.id),
        file, line: lineOf(range.start), endLine: lineOf(range.end) })
    }
  }
  visit(root, [])
  return { target, root, items, prefixes: new Map(), foreignProofs: [], skipped }
}

/** Whether the page still says what it did when its Lean was matched to it. All of the claim has to be the same as what a block quotes
 * (`-- >`): with a part of it, "It is false that …" in front of a claim would still be the claim. Only the capital letter at its start and the
 * full stop at its end don't count, as a claim inside a sentence has neither. Where a quote says more than the page, so that it can be read by
 * itself, the page's own words are on lines of their own (`-- page:`), and the column shows the quote. */
export function quotedWords(item, block) {
  const own = block.text.split('\n').flatMap((line, index) => { const words = /^\s*--\s*page:\s?(.*)$/.exec(line)?.[1]; return words === undefined ? [] : [{ quote: words, line: block.startLine + index }] })
  const read = lines => readWords(lines.map(({ quote }) => quote).join('\n'))
  const quotes = own.length ? own : block.quotes, said = read(quotes), words = own.length && block.quotes.length ? { words: read(block.quotes) } : {}
  if (!said) return { status: 'commentary', reason: 'This block quotes nothing.', changes: [] }
  const alone = text => text.replace(/[.,:;]$/, '').replace(/^\p{L}/u, letter => letter.toLowerCase())
  return alone(said) === alone(item.words) ? { status: 'matched', reason: null, ...words, changes: [] }
    : { status: 'differs', reason: 'The page says something else than the Lean quotes.', ...words, changes: [{ quote: said, line: quotes[0].line, paperText: item.words, sourceLine: item.line, quoteChanges: [], paperChanges: [] }] }
}
