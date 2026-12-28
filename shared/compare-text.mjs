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

/** As `lineUp`, with a version that is too different there saying so instead. */
export function placeInVersions(current, range, versions, file) {
  const far = version => version.text !== undefined && lineUp(current, range, [version], file).grown > MOST_GROWTH
  const checked = versions.map(version => far(version)
    ? { name: version.name, missing: 'Too much around this place is different in that version to line the two up.' } : version)
  const placed = lineUp(current, range, checked.filter(version => !version.missing), file)
  return { ...placed, versions: checked.map(version => version.missing ? version : placed.versions.find(({ name }) => name === version.name)) }
}

/** Paper source as a person reads it in chat. Markdown is that already. */
export function readable(tex, file) {
  if (!isTex(file)) return tex.trim()
  return tex
    .replace(/(?<!\\)%[^\n]*\n?/g, '')
    .replace(/\\label\{[^{}]*\}/g, '')
    .replace(/\\begin\{(equation|displaymath|align|gather|multline)(\*?)\}([\s\S]*?)\\end\{\1\2\}|\\\[([\s\S]*?)\\\]/g, (_, kind, star, inside, bracketed) => {
      const formula = (inside ?? bracketed).trim().replace(/\s*\n\s*/g, ' ')
      return ` $$${kind === 'align' ? `\\begin{aligned} ${formula} \\end{aligned}` : kind === 'gather' || kind === 'multline' ? `\\begin{gathered} ${formula} \\end{gathered}` : formula}$$ `
    })
    .replace(/\\cite[a-zA-Z]*\*?(?:\[([^\]]*)\])?(?:\[([^\]]*)\])?\{([^{}]*)\}/g, (_, a, b, keys) => `[${[a, keys.split(',').map(key => key.trim()).join('; '), b].filter(Boolean).join(' ')}]`)
    .replace(/\\(?!href\b)[a-zA-Z]*ref\*?\{([^{}]*)\}/g, '($1)')
    .replace(/\\(?:emph|textit)\{([^{}]*)\}/g, '*$1*')
    .replace(/\\(?:sub)*(?:section|paragraph)\*?\{([^{}]*)\}/g, '§ $1.')
    .replace(/(?<!\\)~/g, ' ')
    .replace(/\\([%&#_])/g, '$1')
    .replace(/``|''/g, '"')
    .split(/\n\s*\n/).map(paragraph => paragraph.trim().replace(/\s*\n\s*/g, ' ')).filter(Boolean).join('\n\n')
}

/** Which of `next`'s words line up, in order, with words of `base`. */
function shared(base, next) {
  const rows = Array.from({ length: base.length + 1 }, () => new Uint16Array(next.length + 1))
  for (let i = base.length - 1; i >= 0; i--) for (let j = next.length - 1; j >= 0; j--) {
    rows[i][j] = base[i] === next[j] ? rows[i + 1][j + 1] + 1 : Math.max(rows[i + 1][j], rows[i][j + 1])
  }
  const kept = new Set()
  for (let i = 0, j = 0; i < base.length && j < next.length;) {
    if (base[i] === next[j]) { kept.add(j); i++; j++ } else if (rows[i + 1][j] >= rows[i][j + 1]) i++; else j++
  }
  return kept
}

/** The text with the words that are in none of `others` in bold. */
export function markNew(text, others) {
  const split = value => [...value.matchAll(/\$\$[^$]+\$\$|\$[^$]+\$|\[[^\]]*\]|\S+/g)]
  // "soil" and "soil." are one word: where a sentence ends is not a new word.
  const bare = match => match[0].replace(/(?<=.)[.,;:]+$/, '')
  const next = split(text)
  const kept = others.map(other => shared(split(other).map(bare), next.map(bare)))
  let out = '', from = 0
  for (let i = 0; i < next.length; i++) {
    if (kept.some(set => set.has(i))) continue
    let last = i
    while (last + 1 < next.length && !kept.some(set => set.has(last + 1)) && !/\n\s*\n/.test(text.slice(next[last].index, next[last + 1].index))) last++
    const [start, end] = [next[i].index, next[last].index + next[last][0].length]
    out += `${text.slice(from, start)}**${text.slice(start, end).replaceAll('*', '')}**`
    from = end
    i = last
  }
  return out + text.slice(from)
}

const quote = text => text.split('\n').map(line => `> ${line}`.trimEnd()).join('\n')

/**
 * The message a person gets: the place, the reason, then every version by name.
 * The last one is the new text, and says whether it is in the paper yet.
 */
export function comparisonMessage({ file, line, why, versions, now, option = null }) {
  const latest = option === null ? { name: 'Now', text: now } : { name: 'Option, not in the paper', text: option }
  const plain = versions.map(version => ({ ...version, shown: version.missing ? '' : readable(version.passage, file) }))
  if (option !== null) plain.push({ name: 'Now', shown: readable(now, file) })
  // Versions that say the same thing are one block under all their names.
  const groups = []
  for (const version of plain) {
    const same = !version.missing && groups.find(group => !group.missing && group.shown === version.shown)
    if (same) same.names.push(version.name)
    else groups.push({ ...version, names: [version.name] })
  }
  const text = readable(latest.text, file), seen = groups.filter(group => !group.missing).map(group => group.shown)
  const block = (name, body) => `**${name}**\n\n${quote(body)}`
  return [
    `**\`${file}\`, line ${line}.** ${why.trim()}`,
    ...groups.map(group => block(group.names.join(', and the same in '), group.missing ? `*${group.missing}*`
      : group.shown || (group.previous === undefined ? '*Nothing here.*'
        : `*Nothing here. It went straight from "…${readable(group.previous, file)}" to "${readable(group.next, file)}…"*`))),
    block(`${latest.name}${text && seen.length ? ' (new words in bold)' : ''}`, text ? (seen.length ? markNew(text, seen) : text) : '*Cut.*'),
  ].join('\n\n')
}
