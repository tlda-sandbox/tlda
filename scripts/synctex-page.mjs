/**
 * The records of one SyncTeX page that belong to the paper's text.
 *
 * LaTeX builds a page's header and footer when it ships the page, so SyncTeX
 * stamps them with whatever source line it had reached by then. That line's
 * own text is further down the page, or on the next one. The line is on the
 * page's outermost box. Everything else on the page keeps the line it was
 * typeset from, so the box holding all of that is the text, and what bears
 * the shipping line outside it is the header or footer.
 *
 * TeX also stamps the start of each printed line of a paragraph with the source
 * line the paragraph ended on, such as a \begin{equation} right under it. Those
 * records are `borrowed`: words from an earlier source line follow them on the
 * same printed line. One that has them only on a later printed line of the
 * paragraph is `loose`: a printed line can be without a record of its own words,
 * and which one is changes with every edit, so nothing should be tied to it.
 */
const RECORD = /^([[(xhvkg$])(\d+),(\d+):(-?\d+),(-?\d+)/

export function pageText(lines) {
  const records = []
  let shipped = null   // the outermost box's "input,line"
  let box = null       // the innermost box open here
  let text = null      // the smallest box holding every record of another line
  const holding = (a, b) => {
    while (a !== b) { if (a.depth >= b.depth) a = a.parent; else b = b.parent }
    return a
  }
  for (const line of lines) {
    if (line[0] === ']' || line[0] === ')') { box = box?.parent ?? null; continue }
    const match = RECORD.exec(line)
    if (!match) continue
    const [, type, input, number, x, y] = match
    const tag = `${input},${number}`
    shipped ??= tag
    if (box) {
      records.push({ type, input: Number(input), line: Number(number), x: Number(x), y: Number(y), box, furniture: tag === shipped })
      if (tag !== shipped) text = text ? holding(text, box) : box
    }
    if (type === '[' || type === '(') box = { parent: box, depth: box ? box.depth + 1 : 0, vertical: type === '[' }
  }
  // Lines of a paragraph are horizontal boxes; the text is a vertical one.
  while (text && !text.vertical) text = text.parent
  const inText = found => { while (found && found !== text) found = found.parent; return !!found }
  const kept = text ? records.filter(record => !record.furniture || inText(record.box)) : records
  markBorrowed(kept)
  markLoose(kept)
  return kept
}

function markBorrowed(records) {
  const earliest = new Map()   // printed line -> input -> earliest source line after this record
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]
    let row = record.box
    if (row.vertical) continue
    while (row.parent && !row.parent.vertical) row = row.parent
    if (!earliest.has(row)) earliest.set(row, new Map())
    const lines = earliest.get(row)
    const after = lines.get(record.input) ?? Infinity
    record.borrowed = after < record.line
    lines.set(record.input, Math.min(after, record.line))
  }
}

function markLoose(records) {
  const rows = new Map()   // the printed lines, from the bottom up -> their records
  for (const record of records.toReversed()) {
    let row = record.box
    if (row.vertical) continue
    while (row.parent && !row.parent.vertical) row = row.parent
    if (!rows.has(row)) rows.set(row, [])
    rows.get(row).push(record)
  }
  const tag = record => `${record.input},${record.line}`
  // "input,line" -> earliest source line on the printed lines below that also have
  // it. Not only the next one: printed line numbers can stand between them.
  const below = new Map()
  for (const row of rows.values()) {
    const earliest = new Map()   // input -> on this printed line
    for (const { input, line } of row) earliest.set(input, Math.min(earliest.get(input) ?? Infinity, line))
    for (const record of row) record.loose = (below.get(tag(record)) ?? Infinity) < record.line
    for (const record of row) below.set(tag(record), Math.min(below.get(tag(record)) ?? Infinity, earliest.get(record.input)))
  }
}
