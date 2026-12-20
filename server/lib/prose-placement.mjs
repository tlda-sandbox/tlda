import { createHash } from 'node:crypto'
import { literalProseRuns, positionedPage, renderedSpanOnPages } from './history-rendered-text.mjs'

// SyncTeX nominates pages, never the ends of a suggestion. A citation,
// footnote or line wrap can make a source range non-contiguous in print.
function placedRows(pages, text, line, range, records) {
  const rows = []
  function place(run) {
    try {
      rows.push(...renderedSpanOnPages(pages, text, line, run, records))
    } catch {
      // Keep only independently proven words on either side of a gap.
      const words = [...run.text.matchAll(/\S+/gu)]
      if (words.length < 2) return
      const mid = words[Math.floor(words.length / 2)].index
      const left = run.text.slice(0, mid).trimEnd()
      place({ text: left, colStart: run.colStart, colEnd: run.colStart + left.length })
      place({ text: run.text.slice(mid), colStart: run.colStart + mid, colEnd: run.colEnd })
    }
  }
  for (const run of literalProseRuns(line, range)) if (run.literal) place(run)
  return rows
}

// Offsets are UTF-16 in the exact LF snapshot checked by the editor. Return
// one group per suggestion, even when the entire suggestion is unplaceable.
export async function placeProse(text, spans, records, readPage) {
  const byLine = new Map()
  for (const record of records) {
    if (!byLine.has(record.line)) byLine.set(record.line, [])
    byLine.get(record.line).push(record)
  }
  const pages = new Map()
  const result = spans.map(() => [])
  let offset = 0, number = 0
  for (const line of text.split('\n')) {
    const start = offset
    offset += line.length + 1
    const hits = byLine.get(++number)
    if (!hits || !line) continue
    for (const [i, { from, to }] of spans.entries()) {
      if (from >= offset - 1 || to <= start) continue
      const candidates = []
      for (const page of new Set(hits.map(r => r.page))) {
        if (!pages.has(page)) {
          try {
            const bytes = await readPage(page)
            const layout = positionedPage(bytes.toString('utf8'), page)
            layout.sha256 = createHash('sha256').update(bytes).digest('hex')
            pages.set(page, layout)
          } catch {
            // Unsupported layouts cannot disambiguate a competing occurrence.
            pages.set(page, null)
          }
        }
        candidates.push(pages.get(page))
      }
      if (candidates.includes(null)) continue
      const range = { colStart: Math.max(0, from - start), colEnd: Math.min(line.length, to - start) }
      for (const row of placedRows(candidates, text, line, range, hits)) {
        result[i].push({ ...row, sha256: pages.get(row.page).sha256 })
      }
    }
  }
  return result
}
