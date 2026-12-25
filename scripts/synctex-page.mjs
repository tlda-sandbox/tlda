/**
 * The records of one SyncTeX page that belong to the paper's text.
 *
 * LaTeX builds a page's header and footer when it ships the page, so SyncTeX
 * stamps them with whatever source line it had reached by then. That line's
 * own text is further down the page, or on the next one. The line is on the
 * page's outermost box. Everything else on the page keeps the line it was
 * typeset from, so the box holding all of that is the text, and what bears
 * the shipping line outside it is the header or footer.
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
  if (!text) return records
  const inText = found => { while (found && found !== text) found = found.parent; return !!found }
  return records.filter(record => !record.furniture || inText(record.box))
}
