import { createHash } from 'node:crypto'
import { literalProseRuns, onBaseline, positionedPage, renderedSpanOnPages, svgUnits } from './history-rendered-text.mjs'

// Inline math can cut off both sides of the only prose in a suggestion.
// Require unique wording on the source line and a unique printed match on
// its baselines, with that line's SyncTeX points in BOTH surrounding gaps.
// Only the literal words are marked. Never infer the width of a formula.
function betweenFormulas(pages, line, run, records) {
  const left = line.slice(0, run.colStart)
  const right = line.slice(run.colEnd)
  if (!/\$\s+$/.test(left) || !/^\s+\$/.test(right) || /\\\$|\$\$/.test(line)) return []
  if ([left, right].some(side => side.match(/\$/g).length % 2 !== 0)) return []
  const rows = renderedSpanOnPages(pages, line, line, run, records)
  if (rows.length !== 1) return []
  const { page, y, xStart, xEnd } = rows[0]
  const glyphs = pages.find(p => p.number === page).glyphs.filter(g => g.y === y)
  const before = glyphs.findLast(g => g.x < xStart)
  const after = glyphs.find(g => g.x >= xEnd)
  if (!before || !after) return []
  const points = records.filter(r => onBaseline(r, rows[0])).map(r => svgUnits(r.x))
  return points.some(x => before.end <= x && x < xStart) &&
    points.some(x => xEnd <= x && x < after.x) ? rows : []
}

// SyncTeX nominates pages, never the ends of a suggestion. A citation,
// footnote or line wrap can make a source range non-contiguous in print.
function placedRows(pages, text, line, runs, records) {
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
  for (const run of runs) place(run)
  if (!rows.length && runs.length === 1) {
    try {
      return betweenFormulas(pages, line, runs[0], records)
    } catch {
      // Ambiguous or unsupported print stays in the editor only.
    }
  }
  return rows
}

// Offsets are UTF-16 in the exact LF snapshot checked by the editor. Return
// one group per suggestion, even when the entire suggestion is unplaceable.
export async function placeProse(text, spans, records, readPage, retry) {
  const byLine = new Map()
  for (const record of records) {
    if (!byLine.has(record.line)) byLine.set(record.line, [])
    byLine.get(record.line).push(record)
  }
  const pages = new Map()
  const missing = new Set()
  const result = spans.map(() => ({ rows: [], pending: [] }))
  let offset = 0, number = 0
  for (const line of text.split('\n')) {
    const start = offset
    offset += line.length + 1
    const hits = byLine.get(++number)
    if (!hits || !line) continue
    const pageNumbers = [...new Set(hits.map(r => r.page))]
    if (retry && !pageNumbers.includes(retry.page)) continue
    for (const [i, { from, to }] of spans.entries()) {
      if (from >= offset - 1 || to <= start) continue
      const range = { colStart: Math.max(0, from - start), colEnd: Math.min(line.length, to - start) }
      const runs = literalProseRuns(line, range).filter(run => run.literal)
      if (!runs.length) continue
      const candidates = []
      for (const page of pageNumbers) {
        if (!pages.has(page)) {
          try {
            const bytes = await readPage(page)
            const layout = positionedPage(bytes.toString('utf8'), page)
            layout.sha256 = createHash('sha256').update(bytes).digest('hex')
            pages.set(page, page === retry?.page && layout.sha256 !== retry.sha256 ? null : layout)
          } catch (error) {
            if (error?.code === 'ENOENT') missing.add(page)
            // Unsupported layouts cannot disambiguate a competing occurrence.
            pages.set(page, null)
          }
        }
        candidates.push(pages.get(page))
      }
      if (candidates.includes(null)) {
        // A missing SVG can arrive later. An unreadable or unsupported one
        // still prevents proving uniqueness across the line's candidate pages.
        if (!retry && candidates.every((layout, index) => layout || missing.has(pageNumbers[index]))) {
          for (const page of pageNumbers) {
            if (missing.has(page)) result[i].pending.push({ page, from: start + range.colStart, to: start + range.colEnd })
          }
        }
        continue
      }
      for (const row of placedRows(candidates, text, line, runs, hits)) {
        result[i].rows.push({ ...row, sha256: pages.get(row.page).sha256 })
      }
    }
  }
  return result
}
