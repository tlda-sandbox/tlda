// Handwriting in an answer. The strokes are what is kept, each with the answer
// it was started in and its place there; here is the picture's place in the
// homework. The picture itself is made in `shared/answer-drawings.mjs`.
import { parseBlocks, walkBlocks } from './blocks.mjs'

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
