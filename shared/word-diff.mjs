/**
 * Word-level diff of two token sequences (Myers' O(ND) algorithm).
 *
 * The compare view diffs what the reader sees: the words of two rendered
 * pages. A page holds thousands of words and two versions differ in few of
 * them, so the cost has to follow the size of the difference, not the product
 * of the lengths; Myers does.
 *
 * `diffTokens(a, b)` returns, for each side, which token indices changed, and
 * the pairs of indices that matched. Tokens are compared as strings.
 *
 * @returns {NonNullable<ReturnType<typeof diffTokensWithin>>}
 */
export function diffTokens(a, b) {
  return diffTokensWithin(a, b, Infinity)
}

/** The same, or null when they are more than `limit` changes apart, without looking further than that. */
export function diffTokensWithin(a, b, limit) {
  const n = a.length
  const m = b.length
  // Common prefix and suffix are matched outright; Myers runs on the middle.
  let start = 0
  while (start < n && start < m && a[start] === b[start]) start++
  let endA = n
  let endB = m
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }

  const matches = []
  for (let i = 0; i < start; i++) matches.push([i, i])
  const middle = myers(a, b, start, endA, start, endB, limit)
  if (!middle) return null
  for (const pair of middle) matches.push(pair)
  for (let i = 0; i < n - endA; i++) matches.push([endA + i, endB + i])

  const matchedA = new Set(matches.map(([i]) => i))
  const matchedB = new Set(matches.map(([, j]) => j))
  const deleted = []
  const added = []
  for (let i = 0; i < n; i++) if (!matchedA.has(i)) deleted.push(i)
  for (let j = 0; j < m; j++) if (!matchedB.has(j)) added.push(j)
  return { matches, deleted, added }
}

function myers(a, b, a0, a1, b0, b1, limit) {
  const n = a1 - a0
  const m = b1 - b0
  if (n === 0 || m === 0) return n + m > limit ? null : []
  const max = Math.min(n + m, limit)
  const offset = max
  const v = new Int32Array(2 * max + 2)
  // One bit for each step and diagonal: did the furthest path there arrive by
  // adding a word (down) or by deleting one? Keeping the positions themselves
  // took hundreds of megabytes on a long paper.
  const trace = []
  let found = -1
  for (let d = 0; d <= max; d++) {
    const down = new Uint8Array((d >> 3) + 1)
    trace.push(down)
    for (let k = -d; k <= d; k += 2) {
      let x
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]
        const at = (k + d) >> 1
        down[at >> 3] |= 1 << (at & 7)
      } else x = v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) { x++; y++ }
      v[offset + k] = x
      if (x >= n && y >= m) { found = d; break }
    }
    if (found >= 0) break
  }
  if (found < 0) return null
  // The bits give the path back to the start; walking it forward from there
  // recovers the matches, since each step runs as far as the words agree.
  const steps = new Uint8Array(found + 1)
  for (let d = found, k = n - m; d > 0; d--) {
    const at = (k + d) >> 1
    steps[d] = (trace[d][at >> 3] >> (at & 7)) & 1
    k += steps[d] ? 1 : -1
  }
  const pairs = []
  let x = 0
  let y = 0
  for (let d = 0; d <= found; d++) {
    if (d) { if (steps[d]) y++; else x++ }
    while (x < n && y < m && a[a0 + x] === b[b0 + y]) { pairs.push([a0 + x, b0 + y]); x++; y++ }
  }
  return pairs
}
