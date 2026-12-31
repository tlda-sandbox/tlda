/**
 * The slider's versions, spread out around the one its handle is on, so that
 * each can be picked where there are more of them than pixels. The handle is
 * where it was, and so are both ends. The room comes evenly from the rest,
 * which stays as easy to find one's way in as it was.
 */
export interface Stretch {
  /** The version spread around, by its place among them all, and where it is, from 0 to 1. */
  at: number
  where: number
}

/** Between two neighbours at the handle, in pixels. */
const APART = 9
/** How much of the slider on each side of the handle the spreading takes, at most. */
const TAKES = 0.4

export function stretched({ at, where }: Stretch, last: number, width: number) {
  if (last <= 0) return { across: () => 1, version: () => 0 }
  /** One side: how far out a version is that is `far` versions from the handle, and the other way round. */
  const side = (versions: number, share: number) => {
    const even = share / versions, apart = APART / width
    if (!(versions > 0) || !(share > 0) || !(width > 0)) return { out: () => 0, far: () => 0 }
    if (even >= apart) return { out: (far: number) => far * even, far: (out: number) => out / even }
    const takes = share * TAKES, falls = (apart - (1 - TAKES) * even) / takes, all = 1 - Math.exp(-falls * versions)
    const out = (far: number) => (1 - TAKES) * even * far + takes * (1 - Math.exp(-falls * far)) / all
    return {
      out,
      far(wanted: number) {
        let low = 0, high = versions
        for (let i = 0; i < 40; i++) { const middle = (low + high) / 2; if (out(middle) < wanted) low = middle; else high = middle }
        return (low + high) / 2
      },
    }
  }
  const before = side(at, where), after = side(last - at, 1 - where)
  return {
    /** Where a version is, from 0 to 1. */
    across: (version: number) => version < at ? where - before.out(at - version) : where + after.out(version - at),
    /** The place among the versions that is there. */
    version: (across: number) => across < where ? at - before.far(where - across) : at + after.far(across - where),
  }
}
