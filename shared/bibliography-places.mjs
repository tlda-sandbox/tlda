/**
 * Where each reference of a bibliography is printed: `{ key: { page, yTop, yBottom } }`.
 *
 * `text` is the .bbl BibTeX wrote and `points` what TeX typeset from it, as
 * `{ line, page, y }`. A key that is there twice is left out: which one a
 * citation means can't be told. One that runs onto another page is on its first.
 */
export function bibliographyPlaces(text, points) {
  const items = [...text.matchAll(/^[ \t]*\\bibitem\b/gm)].map(({ index }) => index)
  const lineAt = index => text.slice(0, index).split('\n').length
  const ends = [...items.slice(1), text.length]
  const places = new Map()
  for (const [i, start] of items.entries()) {
    const key = keyOf(text.slice(start, ends[i]))
    if (!key) continue
    const [first, last] = [lineAt(start), i < items.length - 1 ? lineAt(ends[i]) : Infinity]
    const printed = points.filter(({ line }) => line >= first && line < last)
    const page = Math.min(...printed.map(point => point.page)), ys = printed.filter(point => point.page === page).map(point => point.y)
    // Baselines: the first line's letters stand above it, the last one's hang below.
    places.set(key, places.has(key) || !ys.length ? null
      : { page, yTop: round(Math.min(...ys) - 10), yBottom: round(Math.max(...ys) + 4) })
  }
  return Object.fromEntries([...places].filter(([, place]) => place))
}

const round = value => Math.round(value * 10) / 10

/** The key after `\bibitem` and its optional `[label]`, which can hold brackets inside braces. */
function keyOf(item) {
  let at = item.indexOf('\\bibitem') + 8
  while (/[\s%]/.test(item[at] ?? '')) at++
  if (item[at] === '[') {
    let depth = 0
    for (at++; at < item.length && (depth || item[at] !== ']'); at++) {
      if (item[at] === '\\') at++
      else if (item[at] === '{') depth++
      else if (item[at] === '}') depth--
    }
    at++
  }
  return /^[\s%]*\{\s*([^{}]+?)\s*\}/.exec(item.slice(at))?.[1]
}
