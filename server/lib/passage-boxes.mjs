/**
 * Where a passage of the source is printed: the boxes of its words on the
 * rendered pages, from its first word to its last.
 *
 * A passage slot names its place by its source file and line and by what it
 * reads like (`readable` in shared/compare-text.mjs). The pages give every
 * printed word with its box (printed-words.mjs), so the passage is found among
 * them by its words, in order. Formulas print as glyphs that read nothing like
 * their source, so a formula in the passage stands for printed words to step
 * over. The SyncTeX line table (`<texBase>-lookup.json`) says roughly where
 * the source line was set, which picks between two places that read alike.
 *
 * Boxes are fractions of their page in the convention of printed-words.mjs
 * strokes: `x` and `w` across, `y` the baseline and `h` the size of the type.
 */
import { diffTokens } from '../../shared/word-diff.mjs'
import { documentWords } from './printed-words.mjs'

/** A word as compared: letters and digits only, without case or accents. */
export const wordKey = text => text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

// How far ahead in the printed words the next word of the passage is looked
// for: past a footnote mark or a stray glyph, and past a formula.
const REACH = 6
const REACH_AFTER_FORMULA = 80
// The share of the passage's words that must be found in order.
const ENOUGH = 0.6
// Two places this close in score read alike; the line table decides.
const ALIKE = 0.02

/**
 * The passage's words in order. One after a formula is marked: printed glyphs
 * come first. `tokens` are the words and the formulas, each word with its number.
 */
export function passageWords(readable, tokens = []) {
  const words = []
  let afterFormula = false
  for (const part of String(readable ?? '').split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+\$)/)) {
    if (/^\$/.test(part) && /\$$/.test(part) && part.length > 1) { afterFormula = true; tokens.push({ key: part.replace(/\s+/g, '') }); continue }
    for (const word of part.replace(/[*_]/g, '').split(/\s+/)) {
      const key = wordKey(word)
      if (!key) continue
      tokens.push({ key, word: words.length })
      words.push({ key, afterFormula })
      afterFormula = false
    }
  }
  return words
}

/** Where the source line was set, as a page and a fraction of its height, or null. */
export function lineHint(lookup, file, line, pages) {
  const lines = lookup?.lines
  if (!lines || !file || !Number.isInteger(line)) return null
  const name = String(file).split('/').pop()
  const main = lookup.meta?.texFile
  const key = n => name === main ? `${n}` : `${name}:${n}`
  // The passage starts on its line or, after a blank or a command, a little below.
  for (const n of [line, ...Array.from({ length: 10 }, (_, k) => line + k + 1), ...Array.from({ length: 10 }, (_, k) => line - k - 1)]) {
    const entry = lines[key(n)]
    if (!entry || entry.borrowed || !Number.isInteger(entry.page)) continue
    const height = pages[entry.page - 1]?.height || 792
    return { page: entry.page, y: Number(entry.y) / height }
  }
  return null
}

/** Whether a line table has any line of this source file. */
export function lookupHasFile(lookup, file) {
  const name = String(file ?? '').split('/').pop()
  if (!name || !lookup?.meta) return false
  return lookup.meta.texFile === name || (lookup.meta.inputFiles ?? []).some(input => String(input).split('/').pop() === name)
}

/**
 * The passage's words matched in order from `start` in `stream`, where
 * `stream[start]` is its word `anchor`. Printed words that match none of it
 * (a formula's glyphs, a footnote mark) are stepped over.
 */
function align(stream, wanted, start, anchor) {
  const budget = Math.max(3, Math.ceil(wanted.length * (1 - ENOUGH)))
  let at = start + 1, matched = 1, last = start, misses = anchor, skipped = 0
  // Which printed words each word of the passage is.
  const printed = new Map([[anchor, [start, start]]])
  for (let i = anchor + 1; i < wanted.length; i++) {
    const { key, afterFormula } = wanted[i], reach = afterFormula ? REACH_AFTER_FORMULA : REACH
    let found = -1, width = 1
    for (let d = 0; d < reach && at + d < stream.length; d++) {
      if (stream[at + d].key === key) { found = at + d; break }
      // A word the page set as two, or two set as one.
      if (stream[at + d].key + (stream[at + d + 1]?.key ?? '') === key) { found = at + d; width = 2; break }
      if (key + (wanted[i + 1]?.key ?? '') === stream[at + d].key) { found = at + d; printed.set(i++, [found, found]); matched++; break }
    }
    if (found < 0) {
      if (++misses > budget) break
      continue
    }
    // Printed words stepped over where the passage has no formula: a place
    // that reads alike with fewer of them is the tighter fit.
    if (!afterFormula) skipped += found - at
    matched++
    last = found + width - 1
    printed.set(i, [found, last])
    at = found + width
  }
  return { first: start, last, printed, matched, skipped, score: matched / wanted.length }
}

/** Boxes for words `first` to `last` of a stream: one for each run of them on a line. */
function boxes(words, first, last, pages) {
  const runs = []
  for (let n = first; n <= last; n++) for (const [part, place] of (words[n].places ?? []).entries()) {
    const run = runs.at(-1)
    if (run && (part || n > first) && run.page === place.page && Math.abs(run.y - place.y) < 0.5 * place.size && place.x > run.x) {
      run.end = Math.max(run.end, place.end)
      if (place.size > run.size) { run.size = place.size; run.y = place.y }
    } else runs.push({ ...place })
  }
  return runs.map(({ page, x, end, y, size }) => {
    const { left, top, width, height } = pages[page - 1]
    return { page, x: (x - left) / width, w: (end - x) / width, y: (y - top) / height, h: size / height }
  })
}

/**
 * What an edit does to the passage as printed: boxes for the words it cuts or
 * replaces or, when it only adds some, the spots where they go, as boxes with
 * no width.
 */
function editBoxes({ words, printed, first, last, at }, readable, edited, pages) {
  const was = [], now = []
  passageWords(readable, was)
  passageWords(edited, now)
  // The printed words of a token. A formula's are those between its neighbours'.
  const known = was.map(({ word }) => printed.get(word)?.map(at))
  const range = n => {
    if (was[n].word !== undefined) return known[n]
    const before = known.slice(0, n).findLast(Boolean), after = known.slice(n + 1).find(Boolean)
    const from = before ? before[1] + 1 : first, to = after ? after[0] - 1 : last
    return to >= from ? [from, to] : undefined
  }
  const cut = [], spots = []
  let i = 0, j = 0
  for (const [x, y] of [...diffTokens(was.map(token => token.key), now.map(token => token.key)).matches, [was.length, now.length]]) {
    const gone = Array.from({ length: x - i }, (_, k) => range(i + k)).filter(Boolean)
    if (gone.length) cut.push(...boxes(words, Math.min(...gone.map(([from]) => from)), Math.max(...gone.map(([, to]) => to)), pages))
    else if (y > j) {
      const before = known.slice(0, i).findLast(Boolean), [spot] = boxes(words, before?.[1] ?? first, before?.[1] ?? first, pages).slice(-1)
      if (spot) spots.push({ ...spot, x: before ? spot.x + spot.w : spot.x, w: 0 })
    }
    i = x + 1
    j = y + 1
  }
  return { cut, spots: cut.length ? [] : spots }
}

/** Which of two places a passage reads alike at is it: more of its words, then fewer stepped over, then nearer its source line. */
const better = (a, b) => a.score > b.score + ALIKE || (a.score > b.score - ALIKE && (a.skipped < b.skipped || (a.skipped === b.skipped && a.where < b.where)))

/** Distance from a page place to the line table's hint: pages count whole. */
const distance = (place, hint, pages) => !hint || !place ? 0
  : Math.abs(place.page - hint.page) + Math.abs((place.y - pages[place.page - 1].top) / pages[place.page - 1].height - hint.y)

/**
 * Locate one passage among the printed words of a document.
 * `pages` are as `pageWords` gives them, each with its `number`.
 * Returns `{ page, anchorY, boxes }`, with `cut` and `spots` when given an
 * `edit` of the passage (editBoxes); where its words can't be found, the
 * place of its source line with no boxes and the reason as `approximate`, or
 * `{ error }` when there is no such place either.
 */
export function locatePassage(pages, document, { readable, file, line, edit }, lookup = null) {
  const wanted = passageWords(readable)
  const hint = lineHint(lookup, file, line, pages)
  // Without its words, the line table still says roughly where it is.
  const roughly = reason => hint ? { page: hint.page, anchorY: hint.y, boxes: [], approximate: reason } : { error: reason }
  if (!wanted.length) return roughly('The passage has no words to find on the page.')
  let best = null
  for (const name of ['body', 'small']) {
    const words = document[name]
    // Words the comparison can read, with where each is in the stream.
    const stream = []
    words.forEach((word, index) => {
      if (word.unreadable != null) return
      const key = wordKey(word.text)
      if (key) stream.push({ key, index })
    })
    const firstOf = new Map()
    stream.forEach(({ key }, j) => { if (!firstOf.has(key)) firstOf.set(key, []); firstOf.get(key).push(j) })
    const anchors = wanted.slice(0, 4).map((word, a) => ({ a, at: firstOf.get(word.key) ?? [] }))
    for (const { a, at } of anchors) for (const j of at) {
      const found = align(stream, wanted, j, a)
      if (found.score < ENOUGH || found.matched < Math.min(2, wanted.length)) continue
      const first = stream[found.first].index, last = stream[found.last].index
      const where = distance(words[first].places?.[0], hint, pages)
      const candidate = { ...found, first, last, words, where, at: n => stream[n].index }
      if (!best || better(candidate, best)) best = candidate
    }
  }
  if (!best) return roughly('The passage is not among the words printed on the current pages.')
  const found = boxes(best.words, best.first, best.last, pages)
  if (!found.length) return { error: 'The passage was found but has no printed boxes.' }
  return { page: found[0].page, anchorY: found[0].y - found[0].h, boxes: found, ...(edit ? editBoxes(best, readable, edit, pages) : {}) }
}

/**
 * Locate passages among a document's printed pages. `pages` as `pageWords`
 * gives them, with `number`; a page that could not be read is
 * `{ number, error }`. Returns `{ [slot_id]: { page, anchorY, boxes } | { error } }`.
 */
export function locatePassages(pages, slots, lookup = null) {
  const document = documentWords(pages)
  const located = {}
  for (const slot of slots) located[slot.slot_id] = locatePassage(pages, document, slot, lookup)
  return located
}
