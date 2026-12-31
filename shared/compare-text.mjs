/**
 * Showing a change to a paper next to the versions it is compared with.
 *
 * The reader has to see what each version says at that place, so none of that
 * is left to whoever made the change: the versions are the ones the reader has
 * open, and what they say is read from the files.
 */

const CONTEXT = 6
// Past this many words of growth, lining a version up shows more of the paper
// than of the change.
const MOST_GROWTH = 200

const isTex = file => /\.(tex|ltx|bbl|sty|cls)$/i.test(file)
const TEX_WORD = /(?<!\\)%[^\n]*|(?<!\\)\$\$[^$]+\$\$|(?<!\\)\$[^$]+\$|(?:\\[a-zA-Z]+\*?(?:\[[^\]\n]*\])*(?:\{[^{}]*\})+|(?:(?!(?<!\\)[$%])\S))+|\S/g
const WORD = /(?<!\\)\$\$[^$]+\$\$|(?<!\\)\$[^$\n]+\$|\S+/g

/** Words with where they sit in the text. A formula or a command with its
 * argument is one word; a TeX comment is none. */
function words(text, file) {
  return [...text.matchAll(isTex(file) ? TEX_WORD : WORD)]
    .filter(match => !(isTex(file) && match[0].startsWith('%')))
    .map(match => ({ word: match[0], start: match.index, end: match.index + match[0].length }))
}

function places(all, wanted) {
  const at = []
  for (let i = 0; i + wanted.length <= all.length && at.length < 2; i++) {
    if (wanted.every((word, k) => all[i + k].word === word)) at.push(i)
  }
  return at
}

/** Where `passage` is in `text`, whatever its line breaks: a range of words. */
export function findPassage(text, passage, file) {
  const all = words(text, file), wanted = words(passage, file).map(item => item.word)
  const at = wanted.length ? places(all, wanted) : []
  if (at.length !== 1) return { error: wanted.length === 0 ? 'empty' : at.length ? 'repeated' : 'missing' }
  return { start: at[0], end: at[0] + wanted.length, line: text.slice(0, all[at[0]].start).split('\n').length }
}

const slice = (text, all, start, end) => start < end ? text.slice(all[start].start, all[end - 1].end) : ''

/** Widen a candidate by copying the exact intervening source, including line breaks. */
export function passageSpan(text, range, file) {
  const all = words(text, file)
  const start = all[range.start].start, end = all[range.end - 1].end
  return {
    offset: start,
    source: text.slice(start, end),
    line: text.slice(0, start).split('\n').length,
    widen(inner, replacement) {
      return text.slice(start, all[inner.start].start) + replacement + text.slice(all[inner.end - 1].end, end)
    },
  }
}

/** Reconstruct the pre-edit span for both Edits registration and batch validation. */
export function displacedPassage(current, range, before, file) {
  const { offset, source: live } = passageSpan(current, range, file)
  const text = current.slice(0, offset) + before + current.slice(offset + live.length)
  return { text, live, range: findPassage(text, before, file) }
}

/** Keep the splice visible, including any fragment of a sentence cut by the range. */
export function surroundingSentences(text, range, file, count = 1) {
  const all = words(text, file)
  if (!count || !all[range.start] || !all[range.end - 1]) return { before: '', after: '' }
  const boundary = i => {
    const gap = text.slice(all[i - 1].end, all[i].start)
    if (/\r?\n\s*\r?\n/.test(gap)) return true
    return !isTex(file) && gap.includes('\n')
      && /^\s*#{1,6}\s/.test(text.slice(text.lastIndexOf('\n', all[i - 1].start - 1) + 1, all[i - 1].end))
  }
  const heading = i => isTex(file)
    ? /^\\(?:begin|end|chapter|part|(?:sub)*(?:section|paragraph))\b/.test(all[i].word)
    : /^#{1,6}$/.test(all[i].word)
  const ends = i => /[.!?]["'”’)}\]]*$/.test(all[i].word) && !/^(?:e\.g|i\.e|Dr|Mr|Mrs|Prof|Fig|Eq|vs|al)\.$/i.test(all[i].word)
  let i = range.start, j = range.end
  for (let n = 0; i > 0 && !boundary(i) && !heading(i - 1);) {
    if (i < range.start && ends(i - 1) && ++n >= count) break
    i--
  }
  for (let n = 0; j < all.length && !boundary(j) && !heading(j);) {
    if (ends(j++) && ++n >= count) break
  }
  return { before: slice(text, all, i, range.start), after: slice(text, all, range.end, j) }
}

/**
 * The same place in every version. The words just before and after it have to be
 * in all of them, once, so where a version changed those too the place grows to
 * take the change in, for every version alike.
 */
function lineUp(current, range, versions, file) {
  const now = words(current, file)
  const others = versions.map(version => ({ ...version, all: words(version.text, file) }))
  const before = i => {
    if (i === 0) return others.map(() => 0)
    const context = now.slice(Math.max(0, i - CONTEXT), i).map(item => item.word)
    const at = others.map(({ all }) => places(all, context))
    return at.every(found => found.length === 1) ? at.map(found => found[0] + context.length) : null
  }
  const after = (j, starts) => {
    if (j === now.length) return others.map(({ all }) => all.length)
    const context = now.slice(j, j + CONTEXT).map(item => item.word)
    const at = others.map(({ all }) => places(all, context))
    return at.every((found, k) => found.length === 1 && found[0] >= starts[k]) ? at.map(found => found[0]) : null
  }
  let i = range.start, starts
  while (!(starts = before(i))) i--
  let j = range.end, ends
  while (!(ends = after(j, starts))) j++
  return {
    start: i, end: j,
    grown: range.start - i + j - range.end,
    lead: slice(current, now, i, range.start),
    tail: slice(current, now, range.end, j),
    now: slice(current, now, i, j),
    versions: others.map(({ all, text, ...version }, k) => ({ ...version, passage: slice(text, all, starts[k], ends[k]),
      previous: slice(text, all, Math.max(0, starts[k] - 5), starts[k]), next: slice(text, all, ends[k], Math.min(all.length, ends[k] + 5)) })),
  }
}

/**
 * The file with `passage` replaced by `next` and every other byte as it was.
 * A TeX comment inside the passage that `next` doesn't have is kept, on its own
 * line above: comments aren't what was compared, so they aren't what is chosen.
 */
export function replacePassage(text, passage, next, file) {
  const range = findPassage(text, passage, file)
  if (range.error) return range
  const all = words(text, file), start = all[range.start].start, end = all[range.end - 1].end
  const comments = !isTex(file) ? [] : [...text.slice(start, end).matchAll(/(?<!\\)%[^\n]*/g)]
    .map(match => match[0].trimEnd()).filter(comment => comment.length > 1 && !next.includes(comment))
  const line = text.lastIndexOf('\n', start - 1) + 1
  const above = comments.map(comment => `${comment}\n`).join('')
  return { line: range.line, text: text.slice(0, line) + above + text.slice(line, start) + next.trim() + text.slice(end) }
}

/** A cut or a repeated replacement needs neighboring words to anchor its undo. */
export function reversibleSpan(text, passage, next, file) {
  const range = findPassage(text, passage, file)
  if (range.error) return range
  const all = words(text, file)
  let start = range.start, end = range.end
  for (;;) {
    const before = slice(text, all, start, end)
    const after = (text.slice(all[start].start, all[range.start].start) + next.trim()
      + text.slice(all[range.end - 1].end, all[end - 1].end)).trim()
    const replaced = replacePassage(text, before, after, file)
    if (!findPassage(replaced.text, after, file).error) return { before, after, ...replaced }
    if (start === 0 && end === all.length) return { error: 'empty' }
    start = Math.max(0, start - 1)
    end = Math.min(all.length, end + 1)
  }
}

/** As `lineUp`, with a version that is too different there saying so instead. */
export function placeInVersions(current, range, versions, file) {
  const far = version => version.text !== undefined && lineUp(current, range, [version], file).grown > MOST_GROWTH
  const checked = versions.map(version => far(version)
    ? { name: version.name, missing: 'Too much around this place is different in that version to line the two up.' } : version)
  const placed = lineUp(current, range, checked.filter(version => !version.missing), file)
  return { ...placed, versions: checked.map(version => version.missing ? version : placed.versions.find(({ name }) => name === version.name)) }
}

const plainTex = tex => tex
  .replace(/\\natexlab|[{}]/g, '')
  .replace(/\\([%&#_])/g, '$1')
  .replace(/(?<!\\)((?:\\\\)*)\\[ \t]+/g, '$1 ')
  .replace(/~/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()

/**
 * What the paper prints for its citations and references, from its last build:
 * the bibliography (.bbl) and the numbers its labels got (theorem-map.json).
 */
export function printedNames(bibliographies = [], labelMaps = []) {
  const cites = new Map(), labels = new Map()
  for (const bbl of bibliographies) {
    for (const [, label, key] of bbl.matchAll(/\\bibitem\s*\[((?:(?!\\bibitem)[\s\S])*?)\]\s*\{([^{}]+)\}/g)) {
      const named = /^([\s\S]*?)\(((?:[^()])*)\)/.exec(label)
      if (named && !cites.has(key)) cites.set(key, { authors: plainTex(named[1]), year: plainTex(named[2]) })
    }
  }
  for (const map of labelMaps) for (const [label, { number, envName, crefName }] of Object.entries(map)) {
    if (number && !labels.has(label)) labels.set(label, { number: plainTex(String(number)), name: crefName || envName || '' })
  }
  return { cites, labels }
}

/** A citation the way natbib prints it. A key it doesn't know stays a key. */
function citation(command, notes, keys, { cites }) {
  const [before, after] = notes.length > 1 ? notes : ['', notes[0] ?? '']
  const inText = /^[Cc]ite(t|alt)/.test(command), bare = /^[Cc]ite(alt|alp|author|year)/.test(command)
  const each = keys.split(',').map(key => key.trim()).map(key => {
    const known = cites.get(key)
    if (!known) return key
    if (/^[Cc]iteauthor/.test(command)) return known.authors
    if (/^citeyear/.test(command)) return known.year
    if (inText) return bare ? `${known.authors} ${known.year}` : `${known.authors} (${known.year}${after && !keys.includes(',') ? `, ${after}` : ''})`
    return `${known.authors}, ${known.year}`
  })
  if (inText || bare) return [before, each.join(inText ? ', ' : '; ')].filter(Boolean).join(' ') + (after && (bare || keys.includes(',') || !cites.has(keys.trim())) ? `, ${after}` : '')
  return `(${[before, each.join('; ')].filter(Boolean).join(' ')}${after ? `, ${after}` : ''})`
}

/** A reference the way the paper prints it. A paper's own command for its appendix has "app" in its name. */
function reference(command, label, { labels }) {
  const known = labels.get(label)
  if (/eqref$/.test(command)) return `(${known?.number ?? label})`
  if (!known) return /^(ref|pageref)$/.test(command) ? label : `(${label})`
  const name = /app/i.test(command) ? 'Appendix' : /^[cC]ref|^autoref/.test(command) ? known.name : ''
  return [name, known.number].filter(Boolean).join(' ')
}

const NO_NAMES = printedNames()
const ACCENTS = { "'": '\u0301', '`': '\u0300', '^': '\u0302', '"': '\u0308' }

/** Bold and italic as the paper prints them, in `readable(…, { type: true })`: apart from the bold that marks a change. */
export const TYPE = { boldOn: '\uE001', boldOff: '\uE002', italicOn: '\uE003', italicOff: '\uE004' }
export const plainType = text => text.replace(/[\uE001-\uE004]/g, '')

/** Paper source as a person reads it in chat. Markdown is that already. `type` keeps its bold and italics (`TYPE`). */
export function readable(tex, file, names = NO_NAMES, { type = false } = {}) {
  if (!isTex(file)) return tex.trim()
  const theoremEnv = (_, kind, opt, body) => {
    const label = body.match(/\\label\{([^{}]*)\}/)?.[1]
    const num = label && names.labels.get(label)?.number
    const title = kind.charAt(0).toUpperCase() + kind.slice(1) + (num ? ` ${num}` : '') + (opt ? ` (${opt.trim()})` : '')
    const head = kind === 'proof' ? `*${title}.*` : `${title}.`
    const inner = body.replace(/\\label\{[^{}]*\}/g, '').trim()
    return `\n\n${head} ${inner}\n\n`
  }
  const openTheorem = (_, kind, opt) => {
    const title = kind.charAt(0).toUpperCase() + kind.slice(1) + (opt ? ` (${opt.trim()})` : '')
    return `\n\n${kind === 'proof' ? `*${title}.*` : `${title}.`} `
  }
  const THEOREM_KINDS = 'theorem|proposition|lemma|corollary|definition|remark|assumption|example|claim|proof'
  return tex
    .replace(/(?<!\\)%[^\n]*\n?/g, '')
    .replace(new RegExp(`\\\\begin\\{(${THEOREM_KINDS})\\*?\\}(?:\\s*\\[([^\\]]*)\\])?([\\s\\S]*?)\\\\end\\{\\1\\*?\\}`, 'g'), theoremEnv)
    .replace(new RegExp(`\\\\begin\\{(${THEOREM_KINDS})\\*?\\}(?:\\s*\\[([^\\]]*)\\])?\\s*`, 'g'), openTheorem)
    .replace(new RegExp(`\\s*\\\\end\\{(${THEOREM_KINDS})\\*?\\}`, 'g'), '\n\n')
    .replace(/\\label\{[^{}]*\}/g, '')
    .replace(/\\(?:sloppy|fussy|noindent|smallskip|medskip|bigskip|clearpage|newpage|pagebreak|linebreak|allowbreak|nonumber|notag)\b\s*/g, '')
    .replace(/\\(?:vspace|hspace)\*?\{[^{}]*\}\s*/g, '')
    .replace(/\\begin\{(equation|displaymath|align|gather|multline)(\*?)\}([\s\S]*?)\\end\{\1\2\}|\\\[([\s\S]*?)\\\]/g, (_, kind, star, inside, bracketed) => {
      const formula = (inside ?? bracketed).trim().replace(/\s*\n\s*/g, ' ')
      return ` $$${kind === 'align' ? `\\begin{aligned} ${formula} \\end{aligned}` : kind === 'gather' || kind === 'multline' ? `\\begin{gathered} ${formula} \\end{gathered}` : formula}$$ `
    })
    .replace(/\\([cC]ite[a-zA-Z]*)\*?((?:\s*\[[^\]]*\]){0,2})\s*\{([^{}]*)\}/g, (_, command, notes, keys) =>
      citation(command, [...notes.matchAll(/\[([^\]]*)\]/g)].map(note => note[1].trim()), keys, names))
    .replace(/\\(?!href\b)([a-zA-Z]*ref)\*?\{([^{}]*)\}/g, (_, command, label) => reference(command, label, names))
    .replace(/\\textbf\{([^{}]*)\}/g, type ? `${TYPE.boldOn}$1${TYPE.boldOff}` : '$1')
    .replace(/\\(?:emph|textit)\{([^{}]*)\}/g, type ? `${TYPE.italicOn}$1${TYPE.italicOff}` : '*$1*')
    // Bold is what marks a change in these messages, so the paper's own is dropped.
    .replace(/\\text(?:bf|rm|sf|tt|sc)\{([^{}]*)\}/g, '$1')
    .replace(/\\\(\s*([\s\S]*?)\s*\\\)/g, (_, formula) => `$${formula}$`)
    .replace(/\\(?:sub)*(?:section|paragraph)\*?\{([^{}]*)\}/g, (_, title) => {
      const clean = title.trim()
      if (type) return `${TYPE.italicOn}${/[.!?:]$/.test(clean) ? clean : `${clean}.`}${TYPE.italicOff}`
      return `§ ${/[.!?:]$/.test(clean) ? clean : `${clean}.`}`
    })
    .replace(/(?<!\\)~/g, ' ')
    .replace(/\\([%&#_])/g, '$1')
    .replace(/``|''/g, '"')
    // Strip TeX control-space (`\ ` / `\<newline>`) in prose only, keeping `\\`
    // linebreaks, `\command` names, and math-mode spacing (`$a \ b$`) intact.
    .split(/(\$\$[\s\S]*?\$\$|\$[^$\n]+\$)/g)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\\(['`^"])(?:\{([a-zA-Z])\}|([a-zA-Z]))/g, (_, accent, braced, plain) => `${braced ?? plain}${ACCENTS[accent]}`.normalize('NFC')).replace(/(?<!\\)((?:\\\\)*)\\(?:[ \t]+|(?:\r?\n(?!\s*\r?\n)))/g, '$1 ')))
    .join('')
    .split(/\n\s*\n/).map(paragraph => paragraph.trim().replace(/\s*\n\s*/g, ' ')).filter(Boolean).join('\n\n')
}

/** Matched `(i, j)` token index pairs in order via LCS. */
function lcsPairs(base, next) {
  const rows = Array.from({ length: base.length + 1 }, () => new Uint16Array(next.length + 1))
  for (let i = base.length - 1; i >= 0; i--) for (let j = next.length - 1; j >= 0; j--) {
    rows[i][j] = base[i] === next[j] ? rows[i + 1][j + 1] + 1 : Math.max(rows[i + 1][j], rows[i][j + 1])
  }
  const pairs = []
  for (let i = 0, j = 0; i < base.length && j < next.length;) {
    if (base[i] === next[j]) { pairs.push([i, j]); i++; j++ } else if (rows[i + 1][j] >= rows[i][j + 1]) i++; else j++
  }
  return pairs
}

/** Which of `next`'s words line up, in order, with words of `base`. */
function shared(base, next) {
  return new Set(lcsPairs(base, next).map(([, j]) => j))
}

// Words kept between two changes are part of one change when there are this few.
const SMALL_GAP = 2
const READABLE_TOKEN = /\$\$[\s\S]+?\$\$|\$[^$\n]+\$|\S+/g
// Keep every math span indivisible, while splitting trailing sentence/clause
// punctuation off words so cutting the end of a sentence keeps its period
// outside ~~cut~~ instead of printing "twelve. ~~of them.~~".
const DIFF_TOKEN = /\$\$[\s\S]+?\$\$|\$[^$\n]+\$|[^\s]+?(?=[.,;:!?]+(?=\s|$))|[.,;:!?]+(?=\s|$)|\S+/g
const stripOutsideMath = (chunk, char) => chunk
  .split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+\$)/g)
  .map((part, i) => i % 2 === 1 ? part : part.replaceAll(char, ''))
  .join('')

function wrapDiffSpan(text, marker, stripChar) {
  // Split around paragraph breaks and display equations so neither ~~ nor **
  // ever straddles a blank line or mixes prose with a block-padded $$...$$.
  return text.split(/(\n\s*\n|\$\$[\s\S]+?\$\$)/g).map(part => {
    if (!part || /^\n\s*\n$/.test(part)) return part
    if (/^\$\$[\s\S]+?\$\$$/.test(part)) return `${marker}${part}${marker}`
    const trimmed = part.trim()
    if (!trimmed) return part
    const clean = stripOutsideMath(trimmed, stripChar).trim()
    if (!clean) return part
    const lead = part.slice(0, part.indexOf(trimmed))
    const tail = part.slice(part.indexOf(trimmed) + trimmed.length)
    return `${lead}${marker}${clean}${marker}${tail}`
  }).join('')
}

const isPunctStart = s => /^[^\p{L}\p{N}\s$]/u.test(s)
const isPunctEnd = s => /[^\p{L}\p{N}\s$]$/u.test(s)
const isWordChar = ch => Boolean(ch) && /[\p{L}\p{N}]/u.test(ch)

function inlineDiffDetail(before, after) {
  if (!before?.trim() || !after?.trim() || before.trim() === after.trim()) return null
  const split = value => [...value.matchAll(DIFF_TOKEN)].map(m => ({
    text: m[0], start: m.index, end: m.index + m[0].length,
  }))
  const bTokens = split(before), aTokens = split(after)
  if (!bTokens.length || !aTokens.length || bTokens.length * aTokens.length > 2_000_000) return null
  const pairs = lcsPairs(bTokens.map(t => t.text), aTokens.map(t => t.text))
  const deleted = bTokens.length - pairs.length
  const added = aTokens.length - pairs.length
  if (deleted === 0 && added === 0) return null
  if (pairs.length === 0) return null
  // Full rewrite threshold: when both sides changed and less than 45% of the
  // shorter passage survives unchanged, clean whole blocks beat word salad.
  if (added > 0 && deleted > 0 && pairs.length / Math.min(bTokens.length, aTokens.length) < 0.45) return null

  const tokenSlice = (src, tokens, first, last) =>
    first <= last ? src.slice(tokens[first].start, tokens[last].end) : ''

  const anchors = [[-1, -1], ...pairs, [bTokens.length, aTokens.length]]
  const parts = []
  const lastChar = () => {
    for (let p = parts.length - 1; p >= 0; p--) if (parts[p].length) return parts[p].at(-1)
    return ''
  }
  let aCursor = 0
  let hasAnyCut = false, hasAnyAdd = false
  for (let k = 0; k < anchors.length - 1; k++) {
    const [bPrev, aPrev] = anchors[k]
    const [bNext, aNext] = anchors[k + 1]
    const bDelStart = bPrev + 1, bDelEnd = bNext - 1
    const aAddStart = aPrev + 1, aAddEnd = aNext - 1
    const hasDel = bDelStart <= bDelEnd
    const hasAdd = aAddStart <= aAddEnd

    if (hasDel || hasAdd) {
      const delRaw = hasDel ? tokenSlice(before, bTokens, bDelStart, bDelEnd) : ''
      const addRaw = hasAdd ? tokenSlice(after, aTokens, aAddStart, aAddEnd) : ''
      const bLeadSep = hasDel && bPrev >= 0 ? before.slice(bTokens[bPrev].end, bTokens[bDelStart].start) : ''
      const bTrailSep = hasDel && bNext < bTokens.length ? before.slice(bTokens[bDelEnd].end, bTokens[bNext].start) : ''
      const aLeadSep = hasAdd ? after.slice(aCursor, aTokens[aAddStart].start) : ''

      // Leading separator before the edit hunk.
      let leadSep = hasAdd ? (aLeadSep || bLeadSep) : bLeadSep
      // CommonMark flanking: an opening ~~ or ** before punctuation cannot follow
      // a word character with no space (e.g. "Hello~~,~~" leaks literal ~~).
      const firstRaw = hasDel ? delRaw : addRaw
      if (!leadSep && isPunctStart(firstRaw) && isWordChar(lastChar())) leadSep = ' '
      if (leadSep) parts.push(leadSep)

      if (hasDel) {
        hasAnyCut = true
        parts.push(wrapDiffSpan(delRaw, '~~', '~'))
        if (hasAdd) parts.push(' ')
      }
      if (hasAdd) {
        hasAnyAdd = true
        parts.push(wrapDiffSpan(addRaw, '**', '*'))
        aCursor = aTokens[aAddEnd].end
      }

      if (aNext < aTokens.length) {
        const nextTok = aTokens[aNext]
        let trailSep = hasAdd ? after.slice(aCursor, nextTok.start) : bTrailSep
        const lastRaw = hasAdd ? addRaw : delRaw
        if (!trailSep && isPunctEnd(lastRaw) && isWordChar(nextTok.text[0])) trailSep = ' '
        if (trailSep) parts.push(trailSep)
        parts.push(nextTok.text)
        aCursor = nextTok.end
      }
    } else if (aNext < aTokens.length) {
      const nextTok = aTokens[aNext]
      parts.push(after.slice(aCursor, nextTok.end))
      aCursor = nextTok.end
    }
  }
  if (aCursor < after.length) parts.push(after.slice(aCursor))
  return { text: parts.join(''), hasCut: hasAnyCut, hasAdd: hasAnyAdd }
}

/**
 * One merged passage showing ~~cut~~ and **added** words inline, keeping every
 * `$…$` and `$$…$$` math span whole. Returns null for identical text or full
 * rewrites where showing both clean versions reads better than word salad.
 */
export function inlineDiff(before, after) {
  return inlineDiffDetail(before, after)?.text ?? null
}

/**
 * The text with what is in none of `others` in bold, or null when so much is
 * different that marking it would only mark everything: a sentence rewritten,
 * as opposed to one added beside sentences that are all still there.
 */
export function markNew(text, others) {
  const split = value => [...value.matchAll(READABLE_TOKEN)]
  // "soil" and "soil." are one word: where a sentence ends is not a new word.
  const bare = match => match[0].replace(/(?<=.)[.,;:]+$/, '')
  const next = split(text)
  const kept = others.map(other => ({ words: split(other).length, at: shared(split(other).map(bare), next.map(bare)) }))
  const old = next.map((_, i) => kept.some(({ at }) => at.has(i)))
  const paragraph = i => /\n\s*\n/.test(text.slice(next[i].index, next[i + 1].index))
  const runs = []
  for (let i = 0; i < next.length; i++) {
    if (old[i]) continue
    const run = runs.at(-1)
    const joins = run && i - run[1] - 1 <= SMALL_GAP && !Array.from({ length: i - run[1] }, (_, k) => paragraph(run[1] + k)).some(Boolean)
    if (joins) run[1] = i; else runs.push([i, i])
  }
  const changed = runs.reduce((sum, [first, last]) => sum + last - first + 1, 0)
  const lost = Math.min(...kept.map(({ words, at }) => words ? 1 - at.size / words : 1))
  if (changed > next.length / 2 && lost > 1 / 3) return null
  let out = '', from = 0
  for (const [first, last] of runs) {
    const start = next[first].index, end = next[last].index + next[last][0].length
    out += `${text.slice(from, start)}${wrapDiffSpan(text.slice(start, end), '**', '*')}`
    from = end
  }
  return out + text.slice(from)
}

/** Stands in `highlightNew`'s text where words of the other version are missing. */
export const CUT_HERE = '\uE000'

/**
 * The whole of `after` with what `before` doesn't have in bold, as Show diff
 * marks the paper in History, however much is new. Where words only went there
 * is nothing to mark, so `CUT_HERE` stands there: for a few words or more, or
 * for any when nothing else would show. Null when the two read the same.
 */
export function highlightNew(before, after) {
  const split = value => [...value.matchAll(READABLE_TOKEN)]
  const bare = match => match[0].replace(/(?<=.)[.,;:]+$/, '')
  const was = split(before ?? ''), now = split(after ?? '')
  if (!now.length || was.length * now.length > 4_000_000) return null
  const pairs = lcsPairs(was.map(bare), now.map(bare)), kept = new Set(pairs.map(([, j]) => j))
  const paragraph = i => /\n\s*\n/.test(after.slice(now[i].index, now[i + 1].index))
  const runs = []
  for (let j = 0; j < now.length; j++) {
    if (kept.has(j)) continue
    const run = runs.at(-1)
    if (run && j - run[1] - 1 <= SMALL_GAP && !Array.from({ length: j - run[1] }, (_, k) => paragraph(run[1] + k)).some(Boolean)) run[1] = j
    else runs.push([j, j])
  }
  // Before which word of `after` something went, and how many words.
  const cuts = new Map()
  const anchors = [[-1, -1], ...pairs, [was.length, now.length]]
  for (let k = 1; k < anchors.length; k++) {
    const gone = anchors[k][0] - anchors[k - 1][0] - 1
    if (gone > 0 && anchors[k][1] === anchors[k - 1][1] + 1 && (gone > SMALL_GAP || !runs.length)) cuts.set(anchors[k][1], gone)
  }
  if (!runs.length && !cuts.size) return null
  let out = '', from = 0
  const upTo = end => { out += after.slice(from, end); from = end }
  const starts = new Map(runs.map(run => [run[0], run]))
  for (let j = 0; j <= now.length; j++) {
    const at = now[j]?.index ?? after.trimEnd().length
    const inside = runs.some(([first, last]) => j > first && j <= last)
    if (cuts.has(j) && !inside) { upTo(at); out += j === now.length ? ` ${CUT_HERE}` : `${CUT_HERE} ` }
    const run = starts.get(j)
    if (!run) continue
    const end = now[run[1]].index + now[run[1]][0].length
    upTo(at)
    out += wrapDiffSpan(after.slice(at, end), '**', '*')
    from = end
  }
  return out + after.slice(from)
}

const quote = text => text.split('\n').map(line => `> ${line}`.trimEnd()).join('\n')

/**
 * The message a person gets: the place, the reason, then any distinct open
 * History version(s), and either one merged inline diff (~~cut~~ / **added**)
 * for surgical edits or clean whole Before/Now + Option/Now blocks for full
 * rewrites.
 */
export function comparisonMessage({ file, line, why, versions, now, option = null, names, editsHref = null, applied = false }) {
  const latest = option === null ? { name: 'Now', text: now } : { name: 'Option, not in the paper', text: option }
  const plain = versions.map(version => ({ ...version, shown: version.missing ? '' : readable(version.passage, file, names) }))
  if (option !== null) plain.push({ name: 'Now', shown: readable(now, file, names) })
  // Versions that say the same thing are one block under all their names.
  const groups = []
  for (const version of plain) {
    const same = !version.missing && groups.find(group => !group.missing && group.shown === version.shown)
    if (same) same.names.push(version.name)
    else groups.push({ ...version, names: [version.name] })
  }
  const text = readable(latest.text, file, names)
  const block = (name, body) => `**${name}**\n\n${quote(body)}`
  const openLink = editsHref ? ` · [Open in Edits](${editsHref})` : ''
  const header = `**\`${file}\`, line ${line}.** ${why.trim()}${openLink}`

  // Prefer one merged inline diff (~~cut~~ / **added**) against the immediate
  // baseline (Now for a proposal, or Before this edit for an applied edit)
  // whenever the edit is surgical, instead of repeating the whole passage twice.
  const baselineName = option !== null ? 'Now' : 'Before this edit'
  const baselineGroup = groups.find(group => !group.missing && group.names.includes(baselineName))
  const merged = baselineGroup && text ? inlineDiffDetail(baselineGroup.shown, text) : null
  if (merged) {
    const otherGroups = groups.filter(group => group !== baselineGroup)
    const alsoNames = baselineGroup.names.filter(n => n !== baselineName)
    const vsPart = alsoNames.length ? `vs. ${alsoNames.join(', ')} and ${baselineName}; ` : applied ? `vs. ${baselineName}, ` : ''
    const legend = [merged.hasCut && '~~cut~~', merged.hasAdd && '**added**'].filter(Boolean).join(' / ')
    return [
      header,
      ...otherGroups.map(group => block(group.names.join(', and the same in '), group.missing ? `*${group.missing}*`
        : group.shown || (group.previous === undefined ? '*Nothing here.*'
          : `*Nothing here. It went straight from "…${readable(group.previous, file, names)}" to "${readable(group.next, file, names)}…"*`))),
      `**${latest.name}** (${vsPart}${legend})\n\n${quote(merged.text)}`,
    ].join('\n\n')
  }

  const seen = groups.filter(group => !group.missing).map(group => group.shown)
  const marked = text && seen.some(Boolean) ? markNew(text, seen.filter(Boolean)) : null
  return [
    header,
    ...groups.map(group => block(group.names.join(', and the same in '), group.missing ? `*${group.missing}*`
      : group.shown || (group.previous === undefined ? '*Nothing here.*'
        : `*Nothing here. It went straight from "…${readable(group.previous, file, names)}" to "${readable(group.next, file, names)}…"*`))),
    block(`${latest.name}${marked ? ' (changes in bold)' : ''}`, marked || text || '*Cut.*'),
  ].join('\n\n')
}
