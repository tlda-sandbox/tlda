/**
 * Comparing two builds of a TeX document by the words they print.
 *
 * The HTML comparison (src/htmlCompare.ts) reads its words from the laid-out
 * page. A TeX page is an SVG that gives every glyph's position, so this does
 * the same with those. Nothing here knows about source files: moving text to
 * another file, or onto another page, changes nothing that is printed.
 */
import { positionedPage } from './history-rendered-text.mjs'
import { diffTokens } from '../../shared/word-diff.mjs'

const letters = text => (text.match(/\p{L}/gu) ?? []).length
const numeric = text => /^\d{1,4}$/.test(text)
const quantile = (values, q) => values.length ? values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))] : NaN

/**
 * One page's words and figures in the order TeX set them, each word with its
 * box. That order keeps a superscript with its base and a footnote apart from
 * the text above it; sorting by position would not.
 */
export function pageWords(svg) {
  const { items, viewBox: [left, top, width, height] } = positionedPage(svg, null)
  const words = []
  let word = null, last = null
  for (const item of items) {
    if (item.figure) { words.push({ figure: item.figure }); word = null; continue }
    const size = Math.max(item.size, last?.size ?? 0)
    const gap = item.x - (last?.end ?? 0)
    // The two populations of gaps dvisvgm leaves are kerns, under 0.05em, and
    // word spaces, over 0.23em.
    if (word && Math.abs(item.y - last.y) < 0.8 * size && gap < 0.15 * size && gap > -1.5 * size) {
      word.text += item.spelling
      word.x = Math.min(word.x, item.x)
      word.end = Math.max(word.end, item.end)
      // An index or an accent belongs to a word whose line the larger type sets.
      if (item.size > word.size + 0.01) { word.size = item.size; word.y = item.y }
    } else words.push(word = { text: item.spelling, x: item.x, end: item.end, y: item.y, size: item.size })
    last = item
  }
  return { left, top, width, height, words }
}

/** Line numbers in the margin, page numbers and running heads: what the page adds to the text. */
function furniture(pages) {
  const found = new Set()
  const readable = pages.filter(page => page.words)
  const text = page => page.words.filter(word => !word.figure)
  // Margins can alternate between odd and even pages.
  for (const odd of [0, 1]) {
    const same = readable.filter(page => page.number % 2 === odd)
    const prose = same.flatMap(text).filter(word => letters(word.text) > 1)
    const left = quantile(prose.map(word => word.x), 0.01), right = quantile(prose.map(word => word.end), 0.99)
    for (const word of same.flatMap(text)) if (numeric(word.text) && (word.end < left - 3 || word.x > right + 3)) found.add(word)
  }
  // In two columns, some line numbers stand between the columns. They are set
  // like the ones outside, under one another and evenly numbered.
  const sizes = new Set([...found].map(word => word.size.toFixed(2)))
  for (const page of readable) {
    const alone = text(page).filter(word => !found.has(word) && numeric(word.text) && sizes.has(word.size.toFixed(2)))
    for (const edge of ['x', 'end']) {
      const columns = Map.groupBy(alone, word => Math.round(word[edge]))
      for (const [at, words] of columns) {
        const column = [...words, ...(columns.get(at + 1) ?? [])].sort((a, b) => a.y - b.y)
        const step = Number(column[1]?.text) - Number(column[0].text)
        if (step > 0 && column.every((word, i) => !i || Number(word.text) - Number(column[i - 1].text) === step)) for (const word of column) found.add(word)
      }
    }
  }
  // Rows at the top and bottom, set off from the text, that repeat from page to page.
  const edges = new Map()
  for (const page of readable) {
    const rows = new Map()
    for (const word of text(page)) {
      if (found.has(word)) continue
      const y = Math.round(word.y)
      if (!rows.has(y)) rows.set(y, [])
      rows.get(y).push(word)
    }
    const heights = [...rows.keys()].sort((a, b) => a - b)
    const last = rows.get(heights.at(-1))
    if (last?.length === 1 && last[0].text === String(page.number)) found.add(last[0])
    // From each edge inwards, up to the first row the text continues from.
    const outer = ys => {
      const crowded = ys.findIndex((y, i) => Math.abs(ys[i + 1] - y) <= 1.5 * Math.max(...rows.get(y).map(word => word.size)))
      return ys.slice(0, crowded < 0 ? 2 : Math.min(crowded, 2))
    }
    for (const y of new Set([...outer(heights), ...outer(heights.toReversed())])) {
      if (!edges.has(y)) edges.set(y, [])
      edges.get(y).push({ number: page.number, row: rows.get(y) })
    }
  }
  const enough = Math.max(2, readable.length * 0.3)
  for (const rows of edges.values()) {
    if (rows.length < enough) continue
    const alike = new Map(), offsets = new Map()
    for (const { number, row } of rows) {
      const shape = row.map(word => word.text.replace(/\d+/g, '#')).join(' ')
      if (!alike.has(shape)) alike.set(shape, [])
      alike.get(shape).push(row)
      for (const { text } of row) if (numeric(text)) {
        const offset = Number(text) - number
        if (!offsets.has(offset)) offsets.set(offset, [])
        offsets.get(offset).push(row)
      }
    }
    for (const group of alike.values()) if (group.length >= enough) for (const word of group.flat()) found.add(word)
    for (const group of offsets.values()) if (group.length >= enough && group.length >= rows.length * 0.6) for (const word of group.flat()) found.add(word)
  }
  return found
}

/**
 * The document's words, with those split at a line or page end joined again.
 * Footnotes and other blocks in smaller type are kept apart from the main
 * text: where one lands on the page depends on where the page ends.
 */
export function documentWords(pages) {
  const left = furniture(pages)
  const count = new Map()
  for (const page of pages) for (const word of page.words ?? []) if (!word.figure) {
    const size = word.size.toFixed(1)
    count.set(size, (count.get(size) ?? 0) + letters(word.text))
  }
  const main = Number([...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0)

  const body = [], small = [], figures = []
  for (const page of pages) {
    if (!page.words) { body.push({ unreadable: page.number }); small.push({ unreadable: page.number }); continue }
    const lines = []
    for (const word of page.words) {
      if (word.figure) { figures.push({ digest: word.figure, page: page.number }); continue }
      if (left.has(word)) continue
      const line = lines.at(-1)
      if (line && Math.abs(word.y - line.y) < 0.8 * line.size && word.x > line.words.at(-1).x) line.words.push(word)
      else lines.push({ y: word.y, size: word.size, words: [word] })
      const now = lines.at(-1)
      if (word.size > now.size) { now.size = word.size; now.y = word.y }
    }
    for (let i = 0; i < lines.length;) {
      let j = i
      while (j < lines.length && (lines[j].size < main * 0.95) === (lines[i].size < main * 0.95)) j++
      const block = lines.slice(i, j)
      // A lone limit under a sum is small too, and belongs where it is.
      const apart = lines[i].size < main * 0.95 && letters(block.flatMap(line => line.words).map(word => word.text).join('')) >= 10
      for (const line of block) line.words.forEach((word, at) => {
        const { x, end, y, size } = word;
        (apart ? small : body).push({ text: word.text, opens: at === 0, closes: at === line.words.length - 1, places: [{ page: page.number, x, end, y, size }] })
      })
      i = j
    }
  }
  const join = stream => {
    const words = []
    for (const word of stream) {
      const before = words.at(-1)
      if (before?.closes && word.opens && /\p{L}-$/u.test(before.text) && /^\p{Ll}/u.test(word.text)) {
        before.text += word.text
        before.places.push(...word.places)
        before.closes = word.closes
      } else words.push(word)
    }
    // A hyphen TeX added and one the author typed look the same at a line end.
    for (const word of words) word.key = word.unreadable == null ? word.text.replace(/(?<=\p{L})-(?=\p{L})/gu, '') : null
    return words
  }
  return { body: join(body), small: join(small), figures }
}

const CAPTION = /^(fig|figure|table|algorithm|listing|scheme|box)\.?$/i

/** "Figure 3" where it starts a line, as a caption does. */
function captions(words) {
  const found = new Set()
  words.forEach((word, i) => {
    const kind = word.opens && CAPTION.exec(word.text)?.[1].toLowerCase()
    const number = kind && /^([A-Z]?\d+(?:\.\d+)*)[.:]?$/.exec(words[i + 1]?.text ?? '')?.[1]
    if (number) found.add(`${kind.slice(0, 3)} ${number}`)
  })
  return found
}

const range = (from, to) => Array.from({ length: to - from }, (_, n) => from + n)
const PHRASE = 4

/**
 * A float can settle on another page, which changes no words but swaps it with
 * the text it passed. Where a changed passage reads the same somewhere else,
 * and either is that float or has one in between, compare the two directly.
 */
function settleFloats(hunks, old, current, compare) {
  const phrases = new Map()
  const phrase = (words, at, i) => at.slice(i, i + PHRASE).map(n => words[n].key).join(' ')
  hunks.forEach((hunk, y) => {
    for (let i = 0; i + PHRASE <= hunk.current.length; i++) phrases.set(phrase(current, hunk.current, i), y)
  })
  hunks.forEach((from, x) => {
    const elsewhere = new Set()
    for (let i = 0; i + PHRASE <= from.old.length; i++) elsewhere.add(phrases.get(phrase(old, from.old, i)))
    for (const y of elsewhere) {
      if (y === undefined || y === x) continue
      const to = hunks[y]
      const labels = captions(to.current.map(n => current[n]))
      const between = current.slice(Math.min(from.to, to.to), Math.max(from.from, to.from))
      if (!captions(between).size && ![...captions(from.old.map(n => old[n]))].some(label => labels.has(label))) continue
      // Whole phrases only: any two passages share a few words.
      const same = compare(from.old, to.current)
      const kept = same.filter((_, i) => {
        const follows = k => same[k] && same[k - 1] && same[k][0] === same[k - 1][0] + 1 && same[k][1] === same[k - 1][1] + 1
        let start = i, end = i
        while (follows(start)) start--
        while (follows(end + 1)) end++
        return end - start + 1 >= PHRASE
      })
      const [sameOld, sameCurrent] = [new Set(kept.map(([n]) => n)), new Set(kept.map(([, n]) => n))]
      from.old = from.old.filter(n => !sameOld.has(n))
      to.current = to.current.filter(n => !sameCurrent.has(n))
    }
  })
}

/** Which words changed between two streams, as indices into each. */
export function changedWords(old, current) {
  // A page that could not be read stands for words nobody has seen.
  const key = (word, side) => word.key ?? `\0${side}${word.unreadable}`
  const a = old.map(word => key(word, 'old')), b = current.map(word => key(word, 'current'))
  // A word found on one side only has changed. Setting those aside first keeps
  // a rewritten document from costing the square of its length.
  const compare = (from, to) => {
    const inA = new Set(from.map(i => a[i])), inB = new Set(to.map(j => b[j]))
    const keepA = from.filter(i => inB.has(a[i])), keepB = to.filter(j => inA.has(b[j]))
    return diffTokens(keepA.map(i => a[i]), keepB.map(j => b[j])).matches.map(([i, j]) => [keepA[i], keepB[j]])
  }
  const matches = compare(a.map((_, i) => i), b.map((_, j) => j))
  const hunks = []
  let i = 0, j = 0
  for (const [x, y] of [...matches, [a.length, b.length]]) {
    if (x > i || y > j) hunks.push({ old: range(i, x), current: range(j, y), from: j, to: y })
    i = x + 1
    j = y + 1
  }
  settleFloats(hunks, old, current, compare)
  const spelled = (words, at) => at.map(n => words[n].key).join('').replaceAll('-', '')
  const changed = hunks.filter(hunk => {
    // What sits opposite an unreadable page may be on it.
    if (hunk.old.some(n => old[n].unreadable != null) || hunk.current.some(n => current[n].unreadable != null)) return false
    // The same letters with a different space between them: TeX set it looser.
    return spelled(old, hunk.old) !== spelled(current, hunk.current)
  })
  return { old: changed.flatMap(hunk => hunk.old).sort((x, y) => x - y), current: changed.flatMap(hunk => hunk.current).sort((x, y) => x - y), hunks: changed }
}

/**
 * Where the changes are in the current text, counted as a reader would: words
 * changed in the same sentence are one change. Words that were only taken out
 * are where they stood.
 */
function changesBySentence(words, hunks, pages) {
  const sentence = []
  words.forEach((word, i) => {
    const before = words[i - 1]
    const starts = i > 0 && /[.?!][)\]”’"']*$/.test(before.text ?? '') && /^[“‘"'([]*[\p{Lu}\d]/u.test(word.text ?? '')
    sentence.push((sentence[i - 1] ?? 0) + (starts ? 1 : 0))
  })
  const changes = []
  let until = -1
  for (const { current, from } of hunks) {
    const first = Math.min(current[0] ?? from, words.length - 1), last = Math.min(current.at(-1) ?? from, words.length - 1)
    if (first < 0) continue
    const repeats = sentence[first] <= until
    until = Math.max(until, sentence[last])
    if (repeats) continue
    const place = (words[first].places ?? words.slice(0, first).findLast(word => word.places)?.places)?.[0]
    if (!place) continue
    const { top, height } = pages[place.page - 1]
    changes.push({ page: place.page, y: (place.y - top) / height })
  }
  return changes
}

/** Strokes for changed words, given as indices: one for each run of them on a line, in fractions of the page. */
function strokes(words, changed, pages) {
  const runs = []
  let last = null
  for (const n of changed) for (const [part, place] of words[n].places.entries()) {
    const run = runs.at(-1)
    if (run && (part || n === last + 1) && run.page === place.page && Math.abs(run.y - place.y) < 0.5 * place.size && place.x > run.x && place.x - run.end < 1.5 * place.size) {
      run.end = Math.max(run.end, place.end)
      if (place.size > run.size) { run.size = place.size; run.y = place.y }
    } else runs.push({ ...place })
    last = n
  }
  return runs.map(({ page, x, end, y, size }) => {
    const { left, top, width, height } = pages[page - 1]
    return { page, x: (x - left) / width, w: (end - x) / width, y: (y - top) / height, h: size / height }
  })
}

/**
 * The pages with a figure that differs. A figure has no words to compare, so it
 * is only the same or not, and one that moved is the same. One drawn again is
 * on both sides: it counts once, on its current page. An old page is given only
 * where fewer figures stand now between the same neighbours, so one went.
 */
export function changedFigures(old, current) {
  const spare = figures => { const count = new Map(); for (const { digest } of figures) count.set(digest, (count.get(digest) ?? 0) + 1); return count }
  const only = (figures, other) => {
    const left = spare(other)
    return new Set(figures.filter(({ digest }) => { const n = left.get(digest) ?? 0; left.set(digest, n - 1); return n <= 0 }))
  }
  const gone = only(old, current), fresh = only(current, old), went = []
  let i = 0, j = 0
  for (const [x, y] of [...diffTokens(old.map(f => f.digest), current.map(f => f.digest)).matches, [old.length, current.length]]) {
    const before = old.slice(i, x).filter(figure => gone.has(figure)), after = current.slice(j, y).filter(figure => fresh.has(figure))
    if (before.length > after.length) went.push(...before)
    i = x + 1
    j = y + 1
  }
  const pages = figures => [...new Set(figures.map(({ page }) => page))]
  return { old: pages(went), current: pages([...fresh]) }
}

/**
 * Compare two builds. Each is its pages in order, `{ number, words, … }` as
 * `pageWords` gives them, or `{ number, error }` for one that cannot be read.
 */
export function comparePrintedPages(old, current) {
  const was = documentWords(old), is = documentWords(current)
  const marks = { historical: [], current: [] }, changes = []
  for (const stream of ['body', 'small']) {
    const changed = changedWords(was[stream], is[stream])
    marks.historical.push(...strokes(was[stream], changed.old, old))
    marks.current.push(...strokes(is[stream], changed.current, current))
    changes.push(...changesBySentence(is[stream], changed.hunks, current))
  }
  const figures = changedFigures(was.figures, is.figures)
  const failed = pages => pages.filter(page => page.error).map(({ number, error }) => ({ page: number, reason: error }))
  return {
    changes: changes.sort((a, b) => a.page - b.page || a.y - b.y),
    historical: { marks: marks.historical, figures: figures.old, unreadable: failed(old) },
    current: { marks: marks.current, figures: figures.current, unreadable: failed(current) },
  }
}

// Fewer words in a row than this read alike by chance.
const TELLING = 8

/**
 * The place in `old` that belongs level with a place in `current`, `{ page, y }`
 * with `y` a fraction of that page. Answers both, as the points to bring level:
 * the nearest line printed in both, or, where the text between two such lines
 * is not in `old`, the place asked about and where it would have been. Null
 * when nothing near enough is in both: `reach` is how many pages away it can be,
 * and is only left out when the pages are all there are.
 */
export function levelPlaces(old, current, { page, y }, reach = Infinity) {
  const was = documentWords(old).body.filter(word => word.key), is = documentWords(current).body.filter(word => word.key)
  const inOld = new Set(was.map(word => word.key)), inCurrent = new Set(is.map(word => word.key))
  const a = was.filter(word => inCurrent.has(word.key)), b = is.filter(word => inOld.has(word.key))
  const sheets = new Map([['old', old], ['current', current]].map(([side, pages]) => [side, new Map(pages.map(sheet => [sheet.number, sheet]))]))
  const place = (side, word) => { const [at] = word.places, { top, height } = sheets.get(side).get(at.page); return { page: at.page, y: (at.y - top) / height } }
  const along = place => place.page + place.y, asked = page + y
  const { matches } = diffTokens(a.map(word => word.key), b.map(word => word.key))
  let above = null, below = null
  for (let from = 0, to; from < matches.length; from = to) {
    to = from + 1
    while (to < matches.length && matches[to][0] === matches[to - 1][0] + 1 && matches[to][1] === matches[to - 1][1] + 1) to++
    if (to - from < TELLING) continue
    for (const [i, j] of matches.slice(from, to)) {
      const pair = { ...place('current', b[j]), old: place('old', a[i]) }
      if (along(pair) <= asked) above = pair
      else { below = pair; break }
    }
    if (below) break
  }
  const off = pair => pair ? Math.abs(along(pair) - asked) : Infinity
  const nearest = off(above) <= off(below) ? above : below
  if (!nearest || off(nearest) > reach) return null
  // Going on from the nearest line would run past the next one the two share, or past the end of the old text.
  const would = along(nearest.old) + asked - along(nearest)
  const limit = nearest === above ? below?.old ?? (reach === Infinity && place('old', was.at(-1))) : above?.old ?? (reach === Infinity && place('old', was[0]))
  return limit && (nearest === above ? would > along(limit) : would < along(limit)) ? { page, y, old: limit } : nearest
}
