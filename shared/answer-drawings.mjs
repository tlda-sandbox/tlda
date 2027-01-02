// The picture of an answer's handwriting, made from its strokes by the class
// server and by the page alike. Its name is that of its contents, so the two can
// tell whether they have the same strokes.
import { layOut } from '../packages/tlda-notebook/src/core/drawing-words.mjs'
import { answerOf, firstDrawingPath } from '../packages/tlda-notebook/src/core/drawings.mjs'
import { captureTldrawToSvg, shortContentHash } from './library-capture.mjs'
import { num, validateSafeSvgMarkup } from './svg-markup.mjs'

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
