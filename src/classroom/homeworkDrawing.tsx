/**
 * Handwriting on a homework's canvas.
 *
 * A stroke that starts inside an answer belongs to that answer, all of it, and
 * one that starts anywhere else is scratch work. What is kept is the strokes,
 * each with its answer and its place there (`meta.answer`), so the class server
 * can make the picture that is handed in from the same strokes, whichever
 * device they were drawn on. The page inside the frame says where its answers
 * are, and leaves room for the ink in them.
 *
 * Scratch work can be selected and saved to the homework's Library with the icon
 * papers have, or carried into an answer.
 */
import { createContext, useContext, useEffect } from 'react'
import { DefaultQuickActions, DefaultQuickActionsContent, TldrawUiMenuItem, useValue, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import { captureTldrawToSvg } from '../../shared/library-capture.mjs'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { getCapturableSelectedShapes } from '../libraryCaptureClient'

type Point = { x: number; y: number }
type NotebookDrawing = {
  strokes: (() => unknown[]) | null
  onLayout: (() => void) | null
  answerAt(x: number, y: number): string | null
  over(answer?: string | null): void
  place(answer: string, make?: boolean): Point | null
  room(heights: Record<string, number>): void
  save(drawing: { svg: string; shapes: string[]; y: number }): Promise<boolean>
}
/** `dx` and `dy` are missing until the answer has made a place for its first stroke. */
type InAnswer = { id: string; dx?: number; dy?: number }

const INK = new Set(['draw', 'line', 'arrow', 'geo', 'text'])
const inAnswer = (shape: TLShape) => (shape.meta as { answer?: InAnswer }).answer

/** The layer the student draws on, and the notebook's place on the canvas. */
export const HomeworkDrawing = createContext<{ layer: Editor | null; book: Editor | null; page: TLShapeId } | null>(null)

/** The notebook in the page, and how its own pixels and the canvas's places go over into each other. */
function notebookIn(book: Editor, page: TLShapeId) {
  const frame = htmlIframeElements.get(page), bounds = book.getShapePageBounds(page)
  const drawing = (frame?.contentWindow as unknown as { tldaNotebook?: { drawing?: NotebookDrawing } } | null)?.tldaNotebook?.drawing
  if (!frame?.offsetWidth || !bounds || !drawing) return null
  const scale = bounds.w / frame.offsetWidth
  return {
    drawing,
    inFrame: ({ x, y }: Point): Point => ({ x: (x - bounds.x) / scale, y: (y - bounds.y) / scale }),
    onCanvas: ({ x, y }: Point): Point => ({ x: bounds.x + x * scale, y: bounds.y + y * scale }),
    scale,
  }
}

async function saveSelection(layer: Editor, book: Editor, page: TLShapeId) {
  const notebook = notebookIn(book, page), bounds = layer.getSelectionPageBounds()
  const shapes = getCapturableSelectedShapes(layer).map(shape => shape.id as string)
  if (!notebook || !shapes.length || !bounds) return
  const picture = captureTldrawToSvg({ records: layer.store.allRecords() as never[], shapeIds: shapes as never })
  if (!picture.ok) throw new Error(picture.error)
  await notebook.drawing.save({ svg: picture.svg, shapes, y: notebook.inFrame(bounds.center).y })
}

/** The strip beside the tools, with Save at its end while scratch work is selected. */
export function HomeworkQuickActions() {
  const { layer = null, book = null, page } = useContext(HomeworkDrawing) ?? {}
  const canSave = useValue('homework-drawing-save', () => Boolean(layer?.isIn('select.idle')
    && getCapturableSelectedShapes(layer).some(shape => !inAnswer(shape))), [layer])
  return <DefaultQuickActions>
    <DefaultQuickActionsContent />
    {layer && book && page && canSave && <TldrawUiMenuItem id="library-save" label="Save to Library" icon="bookmark"
      onSelect={() => { void saveSelection(layer, book, page).catch(error => console.error('The drawing was not saved.', error)) }} />}
  </DefaultQuickActions>
}

/** Keep each answer's strokes with their answer, on every device, as the page changes around them. */
export function useAnswerInk(layer: Editor | null, book: Editor | null, page: TLShapeId) {
  useEffect(() => {
    if (!layer || !book) return
    let pointer: Point | null = null
    let carrying: TLShapeId[] | null = null
    /** What was selected, and where the ink was, when the pointer went down. */
    let held: { touch: boolean; selected: TLShapeId[]; places: TLShape[] } = { touch: false, selected: [], places: [] }
    let soon = 0
    const ink = () => layer.getCurrentPageShapes().filter(shape => INK.has(shape.type as string))
    const put = (shape: TLShape, answer: InAnswer | null) => {
      const { answer: _, ...meta } = shape.meta as Record<string, unknown>
      layer.store.update(shape.id, now => ({ ...now, meta: (answer ? { ...meta, answer } : meta) as TLShape['meta'] }))
    }
    /** `shape` as it lies now, as part of an answer. */
    const putIn = (shape: TLShape, id: string, make: boolean) => {
      const notebook = notebookIn(book, page), at = notebook?.drawing.place(id, make)
      if (!notebook || !at) { put(shape, { id }); return }
      const from = notebook.onCanvas(at)
      put(shape, { id, dx: shape.x - from.x, dy: shape.y - from.y })
    }

    /** With nothing held down: make places for first strokes, room for all of them, and lay them out. */
    const settle = () => {
      soon = 0
      if (layer.isDisposed || book.isDisposed || layer.inputs.isPointing) return
      const notebook = notebookIn(book, page)
      if (!notebook) return
      notebook.drawing.strokes = () => layer.store.allRecords() as unknown[]
      notebook.drawing.onLayout = later
      for (const shape of ink()) {
        const at = inAnswer(shape)
        if (at && at.dx === undefined) putIn(shape, at.id, true)
      }
      const places = new Map<string, Point | null>(), heights: Record<string, number> = {}
      const moved: TLShape[] = []
      for (const shape of ink()) {
        const at = inAnswer(shape)
        if (!at || at.dx === undefined || at.dy === undefined) continue
        if (!places.has(at.id)) {
          const place = notebook.drawing.place(at.id, true)
          places.set(at.id, place && notebook.onCanvas(place))
        }
        const from = places.get(at.id)
        if (!from) continue
        const x = from.x + at.dx, y = from.y + at.dy, bounds = layer.getShapePageBounds(shape)
        if (bounds) heights[at.id] = Math.max(heights[at.id] ?? 0, (at.dy + bounds.maxY - shape.y) / notebook.scale + 10)
        if (Math.abs(x - shape.x) > 0.5 || Math.abs(y - shape.y) > 0.5) moved.push({ ...shape, x, y })
      }
      // Each screen has its own layout, so where the ink lies on this one is not sent to the others.
      if (moved.length) layer.store.mergeRemoteChanges(() => layer.store.put(moved))
      notebook.drawing.room(heights)
    }
    const later = () => { if (!soon) soon = window.setTimeout(settle, 40) }

    const answerUnder = (point: Point) => {
      const notebook = notebookIn(book, page)
      if (!notebook) return null
      const { x, y } = notebook.inFrame(point)
      return notebook.drawing.answerAt(x, y)
    }
    const stopCreated = layer.sideEffects.registerAfterCreateHandler('shape', (shape, source) => {
      if (source !== 'user' || !INK.has(shape.type as string) || shape.parentId !== layer.getCurrentPageId()) return
      // Where a stroke starts is its own origin.
      const id = answerUnder(shape)
      if (id) putIn(shape, id, false)
      else if (inAnswer(shape)) put(shape, null)
    })
    const stopChanged = layer.sideEffects.registerAfterChangeHandler('shape', (before, after, source) => {
      const at = inAnswer(after)
      // Undo brings a stroke's place in its answer back by itself.
      if (source !== 'user' || !at || at.dx === undefined || at.dy === undefined || inAnswer(before) !== at || (before.x === after.x && before.y === after.y)) return
      put(after, { ...at, dx: at.dx + after.x - before.x, dy: at.dy + after.y - before.y })
    })
    const stopListening = layer.store.listen(later, { scope: 'document' })

    const follow = (event: PointerEvent) => {
      // A second finger or a resting hand is not what draws or carries.
      if (!event.isPrimary) return
      pointer = layer.screenToPage({ x: event.clientX, y: event.clientY })
      if (!carrying && layer.isIn('select.translating')) carrying = layer.getSelectedShapeIds()
      if (carrying) notebookIn(book, page)?.drawing.over(answerUnder(pointer))
    }
    const hold = (event: PointerEvent) => {
      if (event.isPrimary) held = { touch: event.pointerType === 'touch', selected: layer.getSelectedShapeIds(), places: ink() }
    }
    const release = () => {
      later()
      if (!carrying) return
      const [carried, id] = [carrying, pointer && answerUnder(pointer)]
      // A finger brushing over ink nobody had selected does not take it along.
      const brushed = held.touch && carried.some(shape => !held.selected.includes(shape)) ? held.places.filter(({ id }) => carried.includes(id)) : null
      carrying = null
      notebookIn(book, page)?.drawing.over()
      // Once tldraw has put it down.
      requestAnimationFrame(() => {
        if (brushed) { layer.store.put(brushed); return }
        for (const shape of carried.map(shape => layer.getShape(shape))) {
          if (!shape || !INK.has(shape.type as string) || (inAnswer(shape)?.id ?? null) === id) continue
          if (id) putIn(shape, id, true)
          else put(shape, null)
        }
      })
    }
    window.addEventListener('pointermove', follow, true)
    window.addEventListener('pointerdown', hold, true)
    window.addEventListener('pointerup', release, true)
    window.addEventListener('pointercancel', release, true)
    // The page opens after the canvas, and again when it is reloaded.
    const look = window.setInterval(() => { if (notebookIn(book, page)?.drawing.onLayout !== later) later() }, 500)
    return () => {
      window.clearInterval(look)
      window.clearTimeout(soon)
      stopCreated(); stopChanged(); stopListening()
      window.removeEventListener('pointermove', follow, true)
      window.removeEventListener('pointerdown', hold, true)
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', release, true)
    }
  }, [layer, book, page])
}
