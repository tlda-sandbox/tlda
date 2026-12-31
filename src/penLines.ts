/**
 * Lines drawn with the pen under or through printed words, and rings around
 * them.
 *
 * Such a mark belongs to its words, as a highlight does, and goes where they
 * go when a document is rebuilt. It keeps the hand's own shape: it is moved,
 * and is cut only where the words now break onto another line.
 */
import { b64Vecs } from '@tldraw/tlschema'
import type { Editor, TLDrawShape, TLShape } from 'tldraw'

export type Box = { x: number; y: number; w: number; h: number }
export type Ink = { x: number; y: number; z?: number }

const right = (box: Box) => box.x + box.w
const middle = (box: Box) => box.y + box.h / 2
const overlap = (a: Box, b: Box) => Math.min(right(a), right(b)) - Math.max(a.x, b.x)

function inkBox(ink: Ink[]): Box {
  const xs = ink.map(point => point.x), ys = ink.map(point => point.y)
  const x = Math.min(...xs), y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

/** Whether ink is a line under or through text of this height. Boxes of text reach a little below the letters' feet. */
function marks(ink: Box, text: Box, size: number): boolean {
  const y = middle(ink)
  return ink.w >= size * 0.7 && ink.h <= size * 0.6 + ink.w * 0.05 &&
    y >= text.y + text.h * 0.3 && y <= text.y + text.h + size * 0.45
}

/** Ink too tall for its length to be a line, whatever is printed there: most handwriting. */
export function couldBeLine(ink: Ink[]): boolean {
  if (ink.length < 2) return false
  const { w, h } = inkBox(ink)
  return w >= 6 && h <= w * 0.9
}

/** Which of some printed words a line is drawn under or through: those it covers at least half of, on one line of text. */
export function wordsMarked(ink: Ink[], words: Box[]): number[] | null {
  if (!couldBeLine(ink)) return null
  const line = inkBox(ink)
  const heights = words.map(word => word.h).sort((a, b) => a - b)
  const rows: Array<{ box: Box; at: number[] }> = []
  words.map((word, at) => ({ word, at })).filter(({ word }) => overlap(word, line) > 0).sort((a, b) => middle(a.word) - middle(b.word)).forEach(({ word, at }) => {
    const row = rows.at(-1)
    if (!row || Math.abs(middle(word) - middle(row.box)) > Math.min(word.h, row.box.h) / 2) { rows.push({ box: { ...word }, at: [at] }); return }
    const { x, y } = row.box
    row.box.x = Math.min(x, word.x)
    row.box.y = Math.min(y, word.y)
    row.box.w = Math.max(x + row.box.w, right(word)) - row.box.x
    row.box.h = Math.max(y + row.box.h, word.y + word.h) - row.box.y
    row.at.push(at)
  })
  const size = heights[heights.length >> 1]
  // Between two lines of text, ink is under the upper one unless it is in the lower one's letters.
  const row = rows.filter(({ box }) => marks(line, box, Math.min(size, box.h))).at(-1)
  if (!row) return null
  const by = row.at.map(at => ({ at, shared: overlap(words[at], line) }))
  const covered = by.filter(({ at, shared }) => shared >= words[at].w / 2)
  const chosen = covered.length ? covered : by.sort((a, b) => b.shared - a.shared).slice(0, 1)
  if (chosen.reduce((sum, { shared }) => sum + shared, 0) < line.w * 0.6) return null
  return chosen.map(({ at }) => at).sort((a, b) => words[a].x - words[b].x)
}

/** A stroke that goes all the way round, or nearly, with room for a word inside. */
export function isRing(ink: Ink[]): boolean {
  if (ink.length < 8) return false
  const box = inkBox(ink), x = box.x + box.w / 2, y = middle(box)
  if (Math.min(box.w, box.h) < 6) return false
  let turned = 0, area = 0
  ink.forEach((point, i) => {
    const next = ink[i + 1] ?? ink[0], [ax, ay, bx, by] = [point.x - x, point.y - y, next.x - x, next.y - y], cross = ax * by - bx * ay
    area += cross / 2
    if (i < ink.length - 1) turned += Math.atan2(cross, ax * bx + ay * by)
  })
  return Math.abs(turned) >= Math.PI * 1.65 && Math.abs(area) >= box.w * box.h * 0.4
}

/** Whether a ring goes around a point. One drawn round twice still does. */
function goesAround(ring: Ink[], x: number, y: number): boolean {
  let turns = 0
  ring.forEach((a, i) => {
    const b = ring[i + 1] ?? ring[0]
    if ((a.y <= y) === (b.y <= y)) return
    if (a.x + (y - a.y) / (b.y - a.y) * (b.x - a.x) > x) turns += b.y > a.y ? 1 : -1
  })
  return turns !== 0
}

/** Which of some printed words a ring is drawn around, for each line of text: those that are mostly inside it. */
export function wordsRinged(ink: Ink[], words: Box[]): number[][] | null {
  if (!isRing(ink)) return null
  const rows: Array<{ box: Box; at: number[] }> = []
  words.map((word, at) => ({ word, at }))
    .filter(({ word }) => [0.2, 0.5, 0.8].flatMap(across => [0.2, 0.5, 0.8].map(down => goesAround(ink, word.x + word.w * across, word.y + word.h * down))).filter(Boolean).length > 5)
    // The tallest first, so that a line's subscripts join it.
    .sort((a, b) => b.word.h - a.word.h)
    .forEach(({ word, at }) => {
      const row = rows.find(({ box }) => Math.abs(middle(box) - middle(word)) <= box.h / 2)
      if (row) row.at.push(at)
      else rows.push({ box: word, at: [at] })
    })
  if (!rows.length) return null
  // The superscripts of the line below are not another line of text.
  return rows.filter(({ box }) => box.h > rows[0].box.h * 0.8).sort((a, b) => a.box.y - b.box.y).map(({ at }) => at.sort((a, b) => words[a].x - words[b].x))
}

/** Whether a ring is still where its words were: somebody can have dragged it off them. */
export function ringHolds(pieces: Ink[][], words: Box[]): boolean {
  const ring = inkBox(pieces.flat())
  return words.length > 0 && words.every(word => {
    const x = word.x + word.w / 2, y = middle(word)
    return x >= ring.x && x <= right(ring) && y >= ring.y && y <= ring.y + ring.h
  })
}

/**
 * A ring's ink for words that were in some boxes and are now in others. It moves
 * whole. Only where words that were on one line now break onto another is it
 * cut, open at the break, and it is whole again when they come back.
 */
export function moveRing(pieces: Ink[][], was: Box[], now: Box[]): Ink[][] {
  const cut = pieces.length > 1 && was.length > 1
  if ((was.length > 1 && !cut) || (now.length === 1 && was.length === 1)) {
    // Words on several lines to begin with have no one place to cut it.
    const [old, next] = [inkBox(was.flatMap(corners)), inkBox(now.flatMap(corners))]
    const dx = next.x + next.w / 2 - old.x - old.w / 2, dy = middle(next) - middle(old)
    return pieces.map(ink => ink.map(point => ({ ...point, x: point.x + dx, y: point.y + dy })))
  }
  const starts = (boxes: Box[]) => boxes.map((_, i) => boxes.slice(0, i).reduce((sum, box) => sum + box.w, 0))
  const from = starts(was), to = starts(now), end = (starts: number[], boxes: Box[]) => starts.at(-1)! + boxes.at(-1)!.w
  const grown = end(to, now) / end(from, was)
  // Along the words, as if they were all on one line, and how far below their middle.
  const points = pieces.flatMap(ink => {
    const box = inkBox(ink), off = (word: Box) => Math.max(0, -overlap(box, word)) * 4 + Math.abs(middle(word) - middle(box))
    const on = was.reduce((best, word, i) => off(word) < off(was[best]) ? i : best, 0)
    return ink.map(point => {
      const along = point.x - was[on].x + from[on]
      const past = along < 0 ? along : Math.max(0, along - end(from, was))
      return { along: (along - past) * grown + past, below: point.y - middle(was[on]), z: point.z }
    })
  })
  const lineAt = (along: number) => Math.max(0, to.filter(start => along >= start).length - 1)
  const cutPieces: Ink[][] = [[]]
  const put = (i: number, along: number, below: number, z?: number) =>
    cutPieces.at(-1)!.push({ x: now[i].x + along - to[i], y: middle(now[i]) + below, ...(z === undefined ? {} : { z }) })
  points.forEach((point, n) => {
    const before = points[n - 1], line = lineAt(point.along)
    if (before) {
      for (let at = lineAt(before.along); at !== line;) {
        const next = at + Math.sign(line - at), edge = to[Math.max(at, next)]
        const below = before.below + (point.below - before.below) * (edge - before.along) / (point.along - before.along)
        put(at, edge, below, point.z)
        cutPieces.push([])
        put(next, edge, below, point.z)
        at = next
      }
    }
    put(line, point.along, point.below, point.z)
  })
  return cutPieces.filter(ink => ink.length > 1)
}
const corners = ({ x, y, w, h }: Box): Ink[] => [{ x, y }, { x: x + w, y: y + h }]

/** Whether a line is still where its words were: somebody can have dragged it off them. */
export function besideWords(pieces: Ink[][], words: Box[]): boolean {
  return words.length > 0 && pieces.every(ink => {
    const line = inkBox(ink)
    return words.some(word => overlap(word, line) >= Math.min(line.w, word.w) * 0.4 && middle(line) >= word.y && middle(line) <= word.y + word.h * 1.7)
  })
}

/**
 * A line's ink for words that were in some boxes and are now in others, one
 * box for each line of text. Each point keeps its place along the words and its
 * height beside them.
 */
export function moveLine(pieces: Ink[][], was: Box[], now: Box[]): Ink[][] {
  const starts = (boxes: Box[]) => boxes.map((_, i) => boxes.slice(0, i).reduce((sum, box) => sum + box.w, 0))
  const length = (boxes: Box[]) => boxes.reduce((sum, box) => sum + box.w, 0)
  const from = starts(was), to = starts(now), grown = length(now) / length(was)
  // Along the words, as if they were all on one line, and how far below their middle.
  const strokes = pieces.map(ink => {
    const y = middle(inkBox(ink))
    const on = was.reduce((best, box, i) => Math.abs(middle(box) - y) < Math.abs(middle(was[best]) - y) ? i : best, 0)
    return ink.map(point => {
      const along = point.x - was[on].x
      // What runs past the words' ends runs as far past them again.
      const past = along < 0 ? along : Math.max(0, along - was[on].w)
      return { along: to[0] + (from[on] + along - past) * grown + past, below: point.y - middle(was[on]), z: point.z }
    })
  })
  // One stroke again, in the order the hand drew it.
  const leftward = strokes.length > 1 && strokes[0][0].along > strokes[0].at(-1)!.along
  const joined = [(leftward ? strokes.reverse() : strokes).flat()]
  return now.flatMap((box, i) => {
    const start = i ? to[i] : -Infinity, end = i < now.length - 1 ? to[i] + box.w : Infinity
    const ink: Ink[] = []
    const put = (along: number, below: number, z?: number) => ink.push({ x: box.x + along - to[i], y: middle(box) + below, ...(z === undefined ? {} : { z }) })
    for (const stroke of joined) stroke.forEach((point, n) => {
      const before = stroke[n - 1]
      if (before && before.along !== point.along) {
        // Where it comes into this line of text, and where it leaves.
        const cuts = [start, end].map(edge => (edge - before.along) / (point.along - before.along)).filter(t => t > 0 && t < 1).sort((a, b) => a - b)
        for (const t of cuts) put(before.along + (point.along - before.along) * t, before.below + (point.below - before.below) * t, point.z)
      }
      if (point.along >= start && point.along <= end) put(point.along, point.below, point.z)
    })
    return ink.length > 1 ? [ink] : []
  })
}

/** Whether a pen mark is tied to words, rather than to its place or its line. */
export const isTiedToWords = (shape: TLShape) => shape.type === 'draw' && Array.isArray(shape.meta.anchoredRects) && shape.meta.anchoredRects.length > 0

type Placed = { x: number; y: number; rotation: number; props: { segments: Array<{ path: string }> } }
/** Whether a mark is where it was and drawn as it was. A save can hand back the same ink as new objects. */
export function sameInk(a: Placed, b: Placed): boolean {
  const [one, other] = [a.props.segments, b.props.segments]
  return a.x === b.x && a.y === b.y && a.rotation === b.rotation &&
    (one === other || (one.length === other.length && one.every((segment, i) => segment.path === other[i].path)))
}

/** A stroke's points on the canvas, one list for each of its pieces. */
export function strokeInk(editor: Editor, { id, props }: Pick<TLDrawShape, 'id' | 'props'>): Ink[][] {
  const transform = editor.getShapePageTransform(id)
  return props.segments.map(({ path, dim }) => b64Vecs.decodePoints(path, dim).map(({ x, y, z }) =>
    ({ ...transform.applyToPoint({ x: x * props.scaleX, y: y * props.scaleY }), z })))
}

const gap = (p: Ink, a: Ink, b: Ink) => {
  const [dx, dy] = [b.x - a.x, b.y - a.y], along = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(p.x - a.x - along * dx, p.y - a.y - along * dy)
}
const side = (p: Ink, a: Ink, b: Ink) => Math.sign((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x))
/** Whether two strokes cross, or nearly touch. */
export const inkMeets = (one: Ink[], other: Ink[], within: number) => one.some((b, i) => {
  const a = one[i - 1] ?? b
  return other.some((d, j) => {
    const c = other[j - 1] ?? d
    return (side(a, c, d) * side(b, c, d) < 0 && side(c, a, b) * side(d, a, b) < 0) ||
      Math.min(gap(a, c, d), gap(b, c, d), gap(c, a, b), gap(d, a, b)) <= within
  })
})

/** Whether a line meets other pen ink that isn't itself a line on words: then it is a side of a box, say, and stays with the drawing. */
export function partOfDrawing(editor: Editor, line: TLDrawShape, words: Box[]): boolean {
  const within = Math.min(...words.map(word => word.h)) * 0.4, bounds = editor.getShapePageBounds(line.id)
  const ink = strokeInk(editor, line).flat()
  return !!bounds && editor.getCurrentPageShapes().some(other => {
    if (other.type !== 'draw' || other.id === line.id || isTiedToWords(other)) return false
    const box = editor.getShapePageBounds(other.id)
    return !!box && box.minX <= bounds.maxX + within && box.maxX >= bounds.minX - within && box.minY <= bounds.maxY + within && box.maxY >= bounds.minY - within &&
      inkMeets(ink, strokeInk(editor, other as TLDrawShape).flat(), within)
  })
}

type Stroke = { props: { segments: unknown[] }; meta: { anchoredRects?: unknown } }
/** A mark over words on several lines of text, as one stroke for each: tldraw would join them with a line across the page. */
export function strokesOf<T extends Stroke>(shape: T): T[] {
  const { segments } = shape.props
  if (segments.length < 2 || !Array.isArray(shape.meta.anchoredRects) || shape.meta.anchoredRects.length < 2) return [shape]
  // A ring cut in pieces is open where it is cut.
  return segments.map(segment => ({ ...shape, props: { ...shape.props, segments: [segment], ...('isClosed' in shape.props ? { isClosed: false } : {}) } }))
}
