// Where a stretch of the document is after the document changed around it, so
// that work from another device can come in while something is being written.

const LIMIT = 4_000_000

/** For each line of `before`, the line of `after` it still is, or -1. Words count for more than blank lines. */
function sameLines(before, after) {
  const same = new Int32Array(before.length).fill(-1)
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) { same[head] = head; head++ }
  let tail = 0
  while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) {
    same[before.length - 1 - tail] = after.length - 1 - tail
    tail++
  }
  const [rows, columns] = [before.length - head - tail, after.length - head - tail]
  if (!rows || !columns || rows * columns > LIMIT) return same
  const width = columns + 1
  const best = new Uint32Array((rows + 1) * width)
  const worth = line => line.trim() ? 1000 : 1
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      best[i * width + j] = Math.max(best[(i + 1) * width + j], best[i * width + j + 1],
        before[head + i] === after[head + j] ? worth(before[head + i]) + best[(i + 1) * width + j + 1] : 0)
    }
  }
  for (let i = 0, j = 0; i < rows && j < columns;) {
    if (before[head + i] === after[head + j] && best[i * width + j] === worth(before[head + i]) + best[(i + 1) * width + j + 1]) { same[head + i] = head + j; i++; j++ }
    else if (best[(i + 1) * width + j] === best[i * width + j]) i++
    else j++
  }
  return same
}

/**
 * Lines [start, end) of `before`, found again in `after`. `kept` says they are
 * all there as they were; otherwise the stretch is what now stands between the
 * lines that were around it.
 */
export function followLines(before, after, start, end) {
  const own = before.slice(start, end)
  const same = sameLines(before, after)
  let from = 0
  for (let i = start - 1; i >= 0; i--) if (same[i] >= 0) { from = same[i] + 1; break }
  if (!own.length) return { start: from, end: from, kept: true }
  let to = after.length
  for (let i = end; i < before.length; i++) if (same[i] >= 0) { to = same[i]; break }
  for (let at = from; at + own.length <= to; at++) {
    if (own.every((line, i) => after[at + i] === line)) return { start: at, end: at + own.length, kept: true }
  }
  while (from < to && !after[from].trim()) from++
  while (to > from && !after[to - 1].trim()) to--
  return { start: from, end: to, kept: false }
}
