/**
 * The printed lines of a built paper, each with the sentences on it, so the
 * ribbon beside a line can say whether all of them are approved.
 *
 * Positions come from the build's word index (word-synctex.mjs), which sets
 * the same pages with every word on its own source line.
 */
import { someWord } from './approved-text.mjs'

/**
 * What SyncTeX says was set where: the spaces, kerns and formulas inside each
 * line of text, in points. Those carry the source line they were read from.
 * Its other records don't always: a box has the line its paragraph ended on,
 * `x` repeats the record before it, and what sits at a line's very edge was
 * put there when the paragraph was broken into lines.
 */
export function readPlaces(synctex) {
  const inputs = new Map(), records = [], baselines = new Set()
  let unit = 1, magnification = 1000, page = 0, here = [], widest = new Map(), shipped = null
  const finish = () => {
    const traced = new Set()
    for (const record of here) {
      const line = widest.get(record.y)
      if (line && (record.x <= line.x + 0.5 || record.x >= line.x + line.w - 0.5)) continue
      records.push(record)
      traced.add(record.y)
    }
    // A line of one word has nothing inside it. It is the last of its paragraph, whose end its box names.
    for (const [y, line] of widest) if (!traced.has(y)) records.push({ ...line.box, only: true })
    here = []; widest = new Map(); shipped = null
  }
  for (const row of synctex.split('\n')) {
    if (row.startsWith('Input:')) { const [, id, path] = /^Input:(\d+):(.*)$/.exec(row) ?? []; if (id) inputs.set(Number(id), path); continue }
    if (row.startsWith('Unit:')) { unit = Number(row.slice(5)) || 1; continue }
    if (row.startsWith('Magnification:')) { magnification = Number(row.slice(14)) || 1000; continue }
    if (row[0] === '{') { page = Number(row.slice(1)) || 0; continue }
    if (row[0] === '}') { finish(); page = 0; continue }
    if (!page) continue
    const [, type, input, line, x, y, w] = /^([[(hvkg$])(\d+),(\d+):(-?\d+),(-?\d+)(?::(-?\d+))?/.exec(row) ?? []
    if (!type) continue
    const scale = unit * magnification / 1000 / 65536
    const at = { inputId: Number(input), line: Number(line), page, x: x * scale, y: y * scale }
    // A page's own box opens it, with the line TeX was reading when the page was full.
    shipped ??= `${input}:${line}`
    if (type === '[') continue
    if (shipped === `${input}:${line}`) at.shipped = true
    baselines.add(`${page}:${y}`)
    if (type === '(') { const width = (w ?? 0) * scale; if (width > (widest.get(at.y)?.w ?? 50)) widest.set(at.y, { x: at.x, w: width, box: at }) }
    else here.push(at)
  }
  finish()
  return { inputs, records, baselines }
}

// Baselines this close are one printed line: an index, an exponent, a fraction.
const ONE_LINE = 6
const HALF_LINE = 6

const says = text => /[\p{L}\p{N}]/u.test(text.replace(/%.*$/, '').replace(/\\[A-Za-z@]+\*?(?:\{[^{}]*\})?/g, ''))

/**
 * `records` are the word index's (`readPlaces`), `fileOf(inputId)` the source file of one or
 * null, `lineMap` says which words each generated line holds, and `version` is
 * the paper as built (approved-text.mjs). Rows come in page order:
 * `{ page, y, top, bottom, sentences: [index], maybe: [index] }`, where `maybe`
 * are sentences with a word that could as well be on the next line.
 * A line of something that isn't the paper's own text has no sentences.
 */
export function printedRows({ records, fileOf, lineMap, version }) {
  const starts = new Map([...version.byFile.keys()].map(file => {
    const text = version.texts.get(file), at = [0]
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) at.push(i + 1)
    return [file, at]
  }))
  const words = new Map()
  for (const { file, generatedLine, line, startCol, endCol, text } of lineMap) {
    const at = starts.get(file)?.[line - 1]
    if (at === undefined) continue
    const from = at + startCol, to = at + endCol
    // A build of other text than this version says nothing about this one.
    const same = version.texts.get(file).slice(from, to) === text
    const sentences = same ? version.byFile.get(file).filter(sentence => sentence.from < to && sentence.to > from && someWord(sentence, (start, end) => start < to && end > from)) : null
    const display = sentences?.length === 1 && sentences[0].display ? sentences[0] : null
    words.set(`${file}:${generatedLine}`, { file, from, to, order: generatedLine, sentences, display, printed: says(text), rows: [] })
  }
  const pages = new Map()
  for (const record of records) {
    if (!pages.has(record.page)) pages.set(record.page, new Map())
    const lines = pages.get(record.page), y = Math.round(record.y * 2) / 2
    if (!lines.has(y)) lines.set(y, [])
    lines.get(y).push(record)
  }
  const rows = []
  for (const [page, lines] of [...pages].sort(([a], [b]) => a - b)) {
    const own = []
    for (const [y, here] of [...lines].sort(([, a], [, b]) => b.length - a.length)) {
      const near = own.filter(row => Math.abs(row.y - y) < ONE_LINE).sort((a, b) => Math.abs(a.y - y) - Math.abs(b.y - y))[0]
      if (near) near.records.push(...here)
      else own.push({ page, y, records: [...here] })
    }
    own.sort((a, b) => a.y - b.y)
    own.forEach((row, i) => {
      row.top = Math.max(row.y - 2 * HALF_LINE + 3, i ? (own[i - 1].y + row.y) / 2 - 3 : -Infinity)
      row.bottom = Math.min(row.y + HALF_LINE - 3, i + 1 < own.length ? (row.y + own[i + 1].y) / 2 - 3 : Infinity)
      row.words = new Set()
      row.maybe = new Set()
      row.shipped = row.records.every(record => record.shipped)
      row.only = row.records.every(record => record.only)
      for (const record of row.records) {
        const file = fileOf(record.inputId)
        let word = file && words.get(`${file}:${record.line}`)
        // The blank line that ends a paragraph: what it ends is before it, and before any comment.
        for (let line = record.line - 1; record.only && word?.sentences?.length === 0; line--) { const earlier = words.get(`${file}:${line}`); if (!earlier) break; word = earlier }
        if (word) row.words.add(word)
        else if (file && starts.has(file)) row.unknown = true
      }
      delete row.records
    })
    // A page's head and foot are set when it is full, so they carry the line
    // TeX was reading then. They are not that line's text.
    for (const edge of [own, own.toReversed()]) for (const row of edge) {
      if (!row.shipped) break
      row.words.clear()
    }
    // TeX finishes the words before a displayed equation once it has read that
    // far, and starts the ones after it where it ended, so the lines on either
    // side can name the equation too. A line with any of their words is theirs.
    for (const { words: here } of own) for (const word of here) {
      if (word.display && [...here].some(({ file, sentences, display }) => file === word.file && sentences?.length && !display)) here.delete(word)
    }
    for (const row of own) for (const word of row.words) word.rows.push(row)
    // Where a paragraph runs into a command, its end is that command. A last
    // line of one word can then only be told by the line before it.
    own.forEach((row, i) => {
      if (row.only && i) for (const word of own[i - 1].words) if (!row.words.has(word)) row.maybe.add(word)
    })
    rows.push(...own)
  }
  // Some printed words leave no trace of their own. One or two at the end of a
  // line can be on it or on the next. More of them are what a command was given
  // to print, a caption or a footnote: TeX reads that whole and sets all of it
  // under the line it ends on, so they count on every line that has only that.
  // A displayed equation has lines to itself, so words outside it are on none of
  // them. A line of one word is the exception: it only names what came after it.
  for (const row of rows) row.alone = row.words.size === 1
  const inOrder = new Map()
  for (const word of words.values()) if (word.rows.length || (word.printed && word.sentences?.length !== 0)) inOrder.set(word.file, [...inOrder.get(word.file) ?? [], word])
  for (const own of inOrder.values()) {
    own.sort((a, b) => a.order - b.order)
    let before = null, silent = []
    const settle = after => {
      const block = after?.rows.filter(row => row.alone) ?? []
      const given = block.length > 0 && (silent.length > 2 || block.length > 2)
      const last = before?.rows.at(-1)
      // A line that prints nothing can be set down where its block began, which is nowhere near the words before it.
      const back = last && after && !after.sentences?.length && rows.indexOf(after.rows[0]) < rows.indexOf(last)
      const next = back ? null : after?.rows[0]
      const canBeOn = (word, traced, row) => row && (row.only || !word.sentences || !traced.sentences || word.display === traced.display)
      silent.forEach((word, n) => {
        const its = given && canBeOn(word, after, block[0])
        if (its) for (const row of block) row.words.add(word)
        if (its && n > 0) return
        const beside = [[before, last], [after, next]].filter(([traced, row]) => canBeOn(word, traced, row)).map(([, row]) => row)
        for (const row of new Set(beside.length ? beside : [last, next])) if (row && !row.words.has(word)) row.maybe.add(word)
      })
      silent = []
    }
    for (const word of own) {
      if (!word.rows.length) { silent.push(word); continue }
      settle(word)
      before = word
    }
    settle(null)
  }
  return rows.map(({ page, y, top, bottom, words: here, maybe, unknown }) => {
    const known = !unknown && [...here, ...maybe].every(({ sentences }) => sentences)
    const on = from => known ? [...new Set([...from].flatMap(({ sentences }) => sentences.map(({ index }) => index)))].sort((a, b) => a - b) : []
    const sentences = on(here)
    return { page, y, top, bottom, known, sentences, maybe: on(maybe).filter(index => !sentences.includes(index)) }
  })
}

/** What the ribbon shows beside each row: `status`, whose `marks`, and whether it breaks above or below. */
export function rowStates(rows, version, { state, breaks }) {
  const first = new Map(), last = new Map()
  rows.forEach((row, at) => { for (const index of row.sentences) { if (!first.has(index)) first.set(index, at); last.set(index, at) } })
  const shown = rows.map(row => {
    const states = [...row.sentences, ...row.maybe].map(index => state[index])
    const status = row.sentences.length && states.every(now => now?.status === states[0]?.status) ? states[0]?.status ?? null : null
    return { page: row.page, y: row.y, top: row.top, bottom: row.bottom, target: row.target, sentences: row.sentences, maybe: row.maybe, status, ...(status && { marks: [...new Set(states.flatMap(now => now.marks))] }) }
  })
  for (const own of version.byFile.values()) {
    let hidden = false
    own.forEach((sentence, i) => {
      if (first.has(sentence.index)) {
        // Something unprinted between two approved sentences isn't approved: a new picture, a changed command.
        if (hidden || breaks.has(sentence.index)) shown[first.get(sentence.index)].breakAbove = true
        hidden = false
      } else if (!state[sentence.index] || breaks.has(sentence.index)) hidden = true
      if (i === own.length - 1 && last.has(sentence.index) && breaks.has(`end:${sentence.file}`)) shown[last.get(sentence.index)].breakBelow = true
    })
  }
  return shown
}
