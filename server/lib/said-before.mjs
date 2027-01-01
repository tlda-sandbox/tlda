/**
 * Whether the words of a passage were in another version of the paper.
 *
 * It matches sentences as the ribbon does (approved-text.mjs), wherever they
 * went, and says nothing about who wrote or approved them. Where a sentence
 * isn't there it looks for the one it came from: what stood between the same
 * neighbours, or else the one most like it. Comments print nothing, so they are
 * no part of a sentence; each line of one is matched by its own words.
 */
import { lineCounter, sameSentences } from './approved-text.mjs'

const words = text => text.toLowerCase().match(/\\[a-z@]+|[\p{L}\p{N}]+/gu) ?? []
const pairs = text => { const all = words(text); return new Set(all.slice(1).map((word, i) => `${all[i]} ${word}`)) }
const shared = (a, b) => { let n = 0; for (const pair of a) if (b.has(pair)) n++; return n }
/** How much of the shorter one is in the other. Three words that agree say nothing. */
const alike = (a, b) => { const n = shared(a, b); return n < 3 ? 0 : n / Math.min(a.size, b.size) }

// Between the same neighbours a sentence needs little in common to be the one that was there.
const IN_PLACE = 0.15, ANYWHERE = 0.5

/** The comments of a text, a line each: `{ from, to, says }`. */
function commentsOf(text) {
  const found = []
  for (const { index, 0: line } of text.matchAll(/^.*$/gm)) {
    const at = /(?<!\\)(?:\\\\)*%/.exec(line)
    if (!at) continue
    const start = at.index + at[0].length - 1, says = line.slice(start).replace(/^[%\s]+/, '').replace(/\s+/g, ' ').trim()
    if (/\p{L}/u.test(says)) found.push({ from: index + start, to: index + line.length, says })
  }
  return found
}

// Words beside an equation are approved with the rest of their sentence, but here only what they say counts.
const wording = ({ own, key }) => own ?? key
const keysOf = ({ sentences }) => {
  const keys = new Map()
  for (const sentence of sentences) keys.set(wording(sentence), [...keys.get(wording(sentence)) ?? [], sentence])
  return keys
}
const tidy = text => text.replace(/\s+/g, ' ').trim()
const textOf = (version, { file, from, to }) => tidy(version.texts.get(file).slice(from, to))

/**
 * What of `file` between two offsets of `now` is in `old`, both versions with
 * their text: `parts`, runs of `{ from, to, comment?, found, where?, said? }`
 * with `found` yes, changed or no, and `gone`, what was there then and is
 * nowhere in the paper now: `{ file, line, text, comment? }`.
 */
export function saidBefore(now, old, file, start = 0, end = Infinity) {
  const own = now.byFile.get(file) ?? [], origin = sameSentences(old, now), then = keysOf(old), current = keysOf(now)
  const asked = own.filter(sentence => sentence.from < end && sentence.to > start)
  const kept = sentence => current.has(wording(sentence))
  const lost = old.sentences.filter(sentence => !kept(sentence)).map(sentence => ({ sentence, pairs: pairs(textOf(old, sentence)) }))
  const whereNow = sentence => origin[sentence.index] === null ? null : old.sentences[origin[sentence.index]]
  /** The nearest sentence before or after one of `own` that is known in `old`, as it was there. */
  const beside = (at, step) => { for (let i = at + step; own[i]; i += step) { const there = whereNow(own[i]); if (there) return there } return null }
  /** What `old` has between two of its sentences, or up to its file's end where one is missing. */
  const between = (left, right) => {
    if (left && right && (left.file !== right.file || left.at >= right.at)) return []
    const all = old.byFile.get((left ?? right)?.file ?? file) ?? []
    return all.slice(left ? left.at + 1 : 0, right ? right.at : all.length)
  }

  const said = new Set(), parts = []
  const add = part => {
    const last = parts.at(-1)
    if (last && !part.comment && !last.comment && last.found === part.found && last.where === part.where && last.said === part.said) last.to = part.to
    else parts.push(part)
  }
  for (const sentence of asked) {
    const { from, to } = sentence, there = then.get(wording(sentence))
    if (there) { add({ from, to, found: 'yes', where: (whereNow(sentence) ?? there.find(each => each.file === file) ?? there[0]).file }); continue }
    // Everything that changed together, against everything that stood there.
    let first = sentence.at, last = sentence.at
    while (own[first - 1] && !then.has(wording(own[first - 1]))) first--
    while (own[last + 1] && !then.has(wording(own[last + 1]))) last++
    const [left, right] = [beside(first, -1), beside(last, 1)]
    const stood = left || right ? between(left, right).filter(each => !kept(each)) : []
    const run = pairs(textOf(now, { file, from: own[first].from, to: own[last].to }))
    let was = stood.length && stood.length <= last - first + 4 && alike(run, pairs(stood.map(each => textOf(old, each)).join(' '))) >= IN_PLACE ? stood : null
    // Of several that changed, the one this came from is told where it can be.
    const mine = pairs(textOf(now, sentence))
    const best = (was ? lost.filter(each => was.includes(each.sentence)) : lost).map(each => ({ ...each, score: alike(mine, each.pairs) })).sort((a, b) => b.score - a.score)[0]
    if (best?.score >= ANYWHERE) was = [best.sentence]
    if (!was) { add({ from, to, found: 'no' }); continue }
    for (const each of was) said.add(each)
    add({ from, to, found: 'changed', where: was[0].file, said: was.map(each => textOf(old, each)).join(' ') })
  }

  const text = now.texts.get(file), oldComments = [...old.byFile.keys()].flatMap(path => commentsOf(old.texts.get(path)).map(comment => ({ ...comment, file: path })))
  const comments = new Set([...now.byFile.keys()].flatMap(path => commentsOf(now.texts.get(path)).map(({ says }) => says)))
  const saidComments = new Set()
  for (const { from, to, says } of commentsOf(text)) {
    if (from >= end || to <= start) continue
    const same = oldComments.filter(comment => comment.says === says), there = same.find(comment => comment.file === file) ?? same[0]
    if (there) { parts.push({ from, to, comment: true, found: 'yes', where: there.file }); continue }
    const mine = pairs(says)
    const best = oldComments.filter(comment => !comments.has(comment.says)).map(comment => ({ comment, score: alike(mine, pairs(comment.says)) })).sort((a, b) => b.score - a.score)[0]
    if (best?.score >= ANYWHERE) { saidComments.add(best.comment); parts.push({ from, to, comment: true, found: 'changed', where: best.comment.file, said: `% ${best.comment.says}` }) } else parts.push({ from, to, comment: true, found: 'no' })
  }
  parts.sort((a, b) => a.from - b.from)

  // What was cut leaves nothing to ask about: it is what stood where this passage came from, up to what is still beside it.
  const whole = start <= 0 && end >= text.length
  const at = asked[0]?.at ?? own.findIndex(sentence => sentence.from >= end), from = at < 0 ? own.length : at
  const known = (i, step) => own[i] && (whereNow(own[i]) ?? (i < from || i > to ? null : beside(i, step)))
  const to = asked.at(-1)?.at ?? from - 1
  // Up to the sentence right beside it if that was there too, or else from the first of its own that was.
  const [left, right] = whole ? [null, null] : [known(from - 1, 0) ?? known(from, 1), known(to + 1, 0) ?? known(to, -1)]
  const place = whole ? old.byFile.get(file) ?? [] : left && right ? between(left, right) : []
  const oldFile = place[0]?.file ?? (left ?? right)?.file ?? file
  const lines = old.texts.has(oldFile) && lineCounter(old.texts.get(oldFile))
  const gone = place.filter(sentence => !kept(sentence) && !said.has(sentence)).map(sentence => ({ file: sentence.file, from: sentence.from, text: textOf(old, sentence) }))
  if (old.byFile.has(oldFile) && (whole || (left && right && left.file === right.file))) {
    const [low, high] = whole ? [0, Infinity] : [left.from, right.to]
    for (const comment of oldComments) if (comment.file === oldFile && comment.from >= low && comment.from < high && !comments.has(comment.says) && !saidComments.has(comment)) gone.push({ file: oldFile, from: comment.from, text: `% ${comment.says}`, comment: true })
  }
  gone.sort((a, b) => a.from - b.from)
  return { parts, gone: gone.map(({ from: offset, ...each }) => ({ ...each, line: lines(offset) })) }
}
