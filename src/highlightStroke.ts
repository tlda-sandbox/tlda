type Point = { x: number; y: number }
type Fragment = Point & { width: number; fontSize: number }

// A stroke's bounding box includes its caps, tilted ends and any momentary
// excursion onto the next line. Measure travel along the ink instead. When
// the gesture really visits two lines, leave both to the multiline resolver.
export function sustainedLine(points: Point[], fragments: Fragment[]) {
  if (points.length < 2 || !fragments.length) return
  const sizes = fragments.map(f => f.fontSize).sort((a, b) => a - b)
  const em = sizes[Math.floor(sizes.length / 2)]
  if (!(em > 0)) return
  const baselines = [...new Set(fragments.filter(f => f.fontSize >= em * 0.8).map(f => f.y))]
  const travel = new Map<number, number>()
  let total = 0
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i]
    const dx = Math.abs(b.x - a.x)
    if (!dx) continue
    total += dx
    const steps = Math.ceil(dx / (em / 3))
    for (let j = 0; j < steps; j++) {
      const y = a.y + (b.y - a.y) * (j + 0.5) / steps
      let distance = em * 0.85, nearest: number | undefined
      for (const baseline of baselines) {
        const d = Math.abs(y - (baseline - em * 0.32))
        if (d < distance) { distance = d; nearest = baseline }
      }
      if (nearest != null) travel.set(nearest, (travel.get(nearest) || 0) + dx / steps)
    }
  }
  const [best, second] = [...travel.entries()].sort((a, b) => b[1] - a[1])
  if (!best || best[1] < em || best[1] < total * 0.8 || (second && second[1] >= em * 1.5)) return
  return { baseline: best[0], em }
}
