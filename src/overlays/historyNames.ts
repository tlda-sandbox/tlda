/**
 * Where the names go over the history slider. Every name has a mark at its
 * place. As many as fit without touching are written out, the nearest to the
 * pointer first, each as close over its place as the edges let it be.
 */
export interface NamedPlace { name: string; hash: string; /** Pixels from the left of the map. */ x: number }
export interface PlacedName extends NamedPlace { left: number; width: number; row: number }

export function placeNames(names: readonly NamedPlace[], { width, near, rows, measure, gap = 10 }: {
  width: number; near: number; rows: number; measure: (name: string) => number; gap?: number
}): PlacedName[] {
  const taken: Array<Array<[number, number]>> = Array.from({ length: rows }, () => [])
  const placed: PlacedName[] = []
  // Two names on one version differ only in name: keep an order that doesn't depend on the pointer.
  for (const name of [...names].sort((a, b) => Math.abs(a.x - near) - Math.abs(b.x - near) || (a.name < b.name ? -1 : 1))) {
    const wide = Math.min(measure(name.name), width), left = Math.max(0, Math.min(width - wide, name.x - wide / 2))
    const row = taken.findIndex(row => row.every(([from, to]) => left >= to + gap || left + wide <= from - gap))
    if (row < 0) continue
    taken[row].push([left, left + wide])
    placed.push({ ...name, left, width: wide, row })
  }
  return placed
}

/** The days along the slider: each where its first version is, leaving out those there is no room for. */
export function placeDays(versions: readonly { timestamp: number }[], across: (index: number) => number, { apart, label }: { apart: number; label: (timestamp: number) => string }) {
  const days: Array<{ x: number; label: string }> = []
  let was = ''
  versions.forEach(({ timestamp }, i) => {
    const day = new Date(timestamp).toDateString()
    if (day === was) return
    was = day
    const x = across(i)
    if (!days.length || x - days[days.length - 1].x >= apart) days.push({ x, label: label(timestamp) })
  })
  return days
}
