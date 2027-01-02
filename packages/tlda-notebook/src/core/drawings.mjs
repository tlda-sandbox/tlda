// Handwriting in an answer. The strokes are what is kept, each with the answer
// it was started in and its place there; the picture in the homework is made
// from them, here, by the class server and by the page alike. Its name is that
// of its contents, so the two can tell whether they have the same strokes.
import { captureTldrawToSvg, shortContentHash } from '../../../../shared/library-capture.mjs'
import { num, validateSafeSvgMarkup } from '../../../../shared/svg-markup.mjs'
import { parseBlocks, walkBlocks } from './blocks.mjs'
import { layOut } from './drawing-words.mjs'

// Without words of its own, it gets no caption. A width the student gave it stays.
const REFERENCE = /!\[[^\]]*\]\(photos\/[\w-]+-drawing-\w+\.svg\)(\{[^}]*\})?/g

/** Whether a piece of the source is an answer's handwriting and nothing else. */
export const isDrawing = raw => /^\s*!\[[^\]]*\]\(photos\/[\w-]+-drawing-\w+\.svg\)(?:\{[^}]*\})?\s*$/.test(raw)

/** What a stroke says of its answer: `{ id, dx, dy }`, or nothing for scratch work. */
export const answerOf = shape => {
  const at = shape?.meta?.answer
  return typeof at?.id === 'string' && Number.isFinite(at.dx) && Number.isFinite(at.dy) ? at : null
}

/** The picture an answer starts with, before the server has seen a stroke. */
export const firstDrawingPath = question => `photos/${question.replace(/[^\w-]+/g, '-')}-drawing-new.svg`

/** A page's text with the pictures the server has where it still says `firstDrawingPath`. */
export function knowDrawings(source, placed) {
  const first = [...placedDrawings(source)].filter(([question, path]) => path === firstDrawingPath(question) && placed.has(question))
  return first.length ? placeDrawings(source, new Map(first.map(([question]) => [question, placed.get(question)]))) : source
}

/** The strokes of one answer, those on typed words with the words under them. */
function draw(shapes, capture, pictures) {
  const plain = shape => ({ ...shape, meta: {} })
  const strokes = shapes.map(shape => ({ id: shape.id, shape, at: shape.meta.answer }))
  if (!strokes.some(({ at }) => at.on)) return capture(shapes.map(plain))
  for (const stroke of strokes) {
    const own = stroke.at.on && capture([{ ...plain(stroke.shape), x: 0, y: 0 }])
    if (own?.ok) stroke.reach = { top: own.bounds.y, bottom: own.bounds.y + own.bounds.h }
  }
  const { placed, loose, markup, width, height } = layOut(strokes, pictures)
  if (!markup) return capture(shapes.map(plain))
  const below = loose.length ? capture(loose.map(({ shape }) => plain(shape))) : null
  const ink = capture(shapes.flatMap(shape => {
    const on = placed.find(({ stroke }) => stroke.id === shape.id)
    if (on) return [{ ...plain(shape), x: on.x, y: on.y }]
    return [{ ...plain(shape), y: shape.y - (below.bounds?.y ?? 0) + height }]
  }))
  if (!ink.ok) return ink
  const { x, y, w, h } = ink.bounds
  const [left, over, right, under] = [Math.min(0, x), Math.min(0, y), Math.max(width, x + w), Math.max(height, y + h)].map(Math.round)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${left} ${over} ${right - left} ${under - over}" width="${right - left}" height="${under - over}">${markup}`
    + `${ink.svg.replace(/^<svg /, `<svg x="${num(x)}" y="${num(y)}" `)}</svg>`
  const checked = validateSafeSvgMarkup(svg)
  return checked.ok ? { ok: true, svg: checked.value } : checked
}

/** The picture of each answer's strokes: question → `{ path, svg, shapes }`. */
export function answerDrawings(records) {
  const byAnswer = new Map()
  for (const shape of records) {
    const at = shape?.typeName === 'shape' && answerOf(shape)
    if (!at) continue
    if (!byAnswer.has(at.id)) byAnswer.set(at.id, [])
    // Each device lays the page out for its own screen, so where a stroke is on
    // the canvas differs; where it is in its answer does not.
    byAnswer.get(at.id).push({ ...shape, x: at.dx, y: at.dy, parentId: 'page:answer', meta: { answer: at } })
  }
  const drawings = new Map(), assets = records.filter(record => record?.typeName === 'asset')
  const pictures = new Map(assets.map(({ id, props }) => [id, props?.src]))
  const capture = shapes => captureTldrawToSvg({ records: [...shapes, ...assets] })
  for (const [question, shapes] of byAnswer) {
    shapes.sort((a, b) => a.index < b.index ? -1 : a.index > b.index ? 1 : a.id < b.id ? -1 : 1)
    const ids = shapes.map(({ id }) => id)
    const picture = draw(shapes, capture, pictures)
    // Strokes with nothing in them yet, or a picture that cannot be made, leave what is there.
    if (!picture.ok) { drawings.set(question, { error: picture.error, shapes: ids }); continue }
    drawings.set(question, { path: firstDrawingPath(question).replace(/new(?=\.svg$)/, shortContentHash(picture.svg)), svg: picture.svg, shapes: ids })
  }
  return drawings
}

const boxes = source => [...walkBlocks(parseBlocks(source).children)]
  .filter(block => block.kind === 'div' && block.classes?.includes('callout-answer') && block.id)

/** Which picture of strokes each answer holds: question → path. */
export function placedDrawings(source) {
  source = source.replaceAll('\r\n', '\n')
  const lines = source.split('\n')
  return new Map(boxes(source).flatMap(box => {
    const [found] = lines.slice(box.start, box.end).join('\n').match(REFERENCE) || []
    return found ? [[box.id.replace(/^ans-/, ''), /\((photos\/[^)]+)\)/.exec(found)[1]]] : []
  }))
}

/**
 * `source` with each answer holding the picture `paths` gives it, once: where
 * the student has it, or else after what they wrote. `null` takes it out, and
 * an answer that `paths` does not name is left alone.
 */
export function placeDrawings(source, paths) {
  if (source.includes('\r\n')) return placeDrawings(source.replaceAll('\r\n', '\n'), paths).replaceAll('\n', '\r\n')
  const lines = source.split('\n')
  for (const box of boxes(source).reverse()) {
    const question = box.id.replace(/^ans-/, '')
    if (!paths.has(question)) continue
    const path = paths.get(question)
    let placed = false
    let inside = lines.slice(box.start + 1, box.end - 1)
    const before = inside.join('\n')
    const after = before.replace(REFERENCE, (_, attributes = '') => {
      if (!path || placed) return ''
      placed = true
      return `![](${path})${attributes}`
    })
    if (after !== before) inside = after.split('\n')
    if (path && !placed) {
      while (inside.length && !inside.at(-1).trim()) inside.pop()
      inside.push(...(inside.length ? [''] : []), `![](${path})`, '')
    } else if (after !== before && !inside.some(line => line.trim())) inside = ['']
    lines.splice(box.start + 1, box.end - box.start - 2, ...inside)
  }
  return lines.join('\n')
}
