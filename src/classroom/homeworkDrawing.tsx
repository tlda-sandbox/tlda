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
import { DefaultQuickActions, DefaultQuickActionsContent, DefaultSizeStyle, DefaultToolbar, TldrawUiButtonIcon, TldrawUiMenuItem, TldrawUiToolbarButton, atom, react, useTools, useValue, type Editor, type TLAsset, type TLAssetId, type TLShape, type TLShapeId } from 'tldraw'
import { answerDrawings, type AnswerDrawing } from '../../shared/answer-drawings.mjs'
import { captureTldrawToSvg } from '../../shared/library-capture.mjs'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { getCapturableSelectedShapes } from '../libraryCaptureClient'
import { ToolbarButton } from '../toolbar/FormatToolbar'

type Point = { x: number; y: number }
type NotebookDrawing = {
  drawn: (() => Map<string, AnswerDrawing>) | null
  changed: Set<string>
  onLayout: (() => void) | null
  answerAt(x: number, y: number): string | null
  over(answer?: string | null): void
  place(answer: string, make?: boolean): Point | null
  review: ((on: boolean) => void) | null
  room(heights: Record<string, number>): void
  words(answer: string, box: Point & { w: number; h: number }, start: Point, scale: number): OnWords | null
  follow(answer: string, on: OnWords, scale: number): (Point & { nodes: unknown[]; on?: OnWords; wide?: undefined }) | { wide: true } | null | undefined
  pictures(wide: string[]): string[]
  unpin(held: Set<unknown>): void
  save(drawing: { svg: string; shapes: string[]; y: number }): Promise<boolean>
}
/** The typed words a stroke is on, and its place from the top left of the paragraph they begin in. */
type OnWords = Point & { key: string; n: number; all: string[]; at: number; words: { w: number; h: number; keys: [string, number][]; runs: unknown[]; pictures?: Record<string, string> } }
/** `dx` and `dy` are missing until the answer has made a place for its first stroke. */
type InAnswer = { id: string; dx?: number; dy?: number; on?: OnWords }

/** A pen about as heavy as the typed words, at every size there is to choose. */
const PEN = 0.5
const INK = new Set(['draw', 'line', 'arrow', 'geo', 'text'])
const inAnswer = (shape: TLShape) => (shape.meta as { answer?: InAnswer }).answer

/** Whether the page shows what goes in, without the ink and with nothing to draw with. */
export const reviewing = atom('homework being reviewed', false)

/** Strokes this screen has no room for, which the page shows in their answer's picture instead. */
export const shownInPictures = atom<ReadonlySet<string>>('ink shown in pictures', new Set())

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
    width: frame.offsetWidth,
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

/** On a phone: what is done with ink that is selected, over the row of tools, and nothing there otherwise. */
export function PhoneQuickActions() {
  const { layer = null } = useContext(HomeworkDrawing) ?? {}
  const selected = useValue('homework ink selected', () => Boolean(layer?.isIn('select') && layer.getSelectedShapeIds().length), [layer])
  return selected ? <HomeworkQuickActions /> : null
}

/** On a phone the tools are one row under the answer, those for writing first and the rest behind the last. */
export function PhoneToolbar({ toolIds }: { toolIds: readonly string[] }) {
  const tools = useTools(), { layer = null } = useContext(HomeworkDrawing) ?? {}
  const canUndo = useValue('homework ink can undo', () => Boolean(layer?.getCanUndo()), [layer])
  const first = ['draw', 'highlight', 'eraser']
  const button = (id: string) => tools[id] && <ToolbarButton key={id} toolId={id} tool={tools[id]} />
  return <DefaultToolbar orientation="horizontal" minItems={4} maxItems={4}>
    {first.map(button)}
    <TldrawUiToolbarButton type="tool" data-testid="phone-undo" data-value="undo" title="Undo" disabled={!canUndo} onClick={() => layer?.undo()}>
      <TldrawUiButtonIcon icon="undo" />
    </TldrawUiToolbarButton>
    {toolIds.filter(id => !first.includes(id)).map(button)}
  </DefaultToolbar>
}

/** Keep each answer's strokes with their answer, on every device, as the page changes around them. */
export function useAnswerInk(layer: Editor | null, book: Editor | null, page: TLShapeId) {
  useEffect(() => {
    if (!layer || !book) return
    let pointer: Point | null = null
    let carrying: TLShapeId[] | null = null
    /** What was selected, and where the ink was, when the pointer went down. */
    let held: { touch: boolean; selected: TLShapeId[]; places: TLShape[] } = { touch: false, selected: [], places: [] }
    /** Strokes that are being drawn: what they are on is known once they are whole. */
    const fresh = new Set<TLShapeId>()
    /** Answers whose strokes changed here. The page takes them out once the class server has them that way. */
    const changed = new Set<string>()
    const change = (shape: TLShape) => { const at = inAnswer(shape); if (at) changed.add(at.id) }
    let soon = 0, tool = 'select'
    const ink = () => layer.getCurrentPageShapes().filter(shape => INK.has(shape.type as string))
    const put = (shape: TLShape, answer: InAnswer | null) => {
      const { answer: _, ...meta } = shape.meta as Record<string, unknown>
      // What the page inside the frame made is not an object of this one.
      if (answer?.on) {
        const on = JSON.parse(JSON.stringify(answer.on)) as OnWords
        // A plot or photo is kept once, however much is written on it.
        const fresh = Object.entries(on.words.pictures ?? {}).filter(([id]) => !layer.getAsset(id as TLAssetId))
        delete on.words.pictures
        if (fresh.length) {
          layer.run(() => layer.createAssets(fresh.map(([id, src]) => ({ id: id as TLAssetId, typeName: 'asset', type: 'image', meta: {},
            props: { name: 'picture', src, w: 1, h: 1, mimeType: src.slice(5, src.indexOf(';')), isAnimated: false } }) as TLAsset)), { history: 'ignore' })
        }
        answer = { ...answer, on }
      }
      layer.store.update(shape.id, now => ({ ...now, meta: (answer ? { ...meta, answer } : meta) as TLShape['meta'] }))
    }
    /** `shape` as it lies now, as part of an answer. */
    const putIn = (shape: TLShape, id: string, make: boolean) => {
      const notebook = notebookIn(book, page), at = notebook?.drawing.place(id, make)
      if (!notebook || !at) { put(shape, { id }); return }
      const from = notebook.onCanvas(at), bounds = layer.getShapePageBounds(shape), { scale } = notebook
      const on = bounds && !layer.inputs.isPointing && notebook.drawing.words(id, { ...notebook.inFrame(bounds), w: bounds.w / scale, h: bounds.h / scale }, notebook.inFrame(shape), scale)
      put(shape, { id, dx: shape.x - from.x, dy: shape.y - from.y, ...(on ? { on } : {}) })
    }

    /** With nothing held down: make places for first strokes, room for all of them, and lay them out. */
    const settle = () => {
      soon = 0
      if (layer.isDisposed || book.isDisposed || layer.inputs.isPointing) return
      const notebook = notebookIn(book, page)
      if (!notebook) return
      notebook.drawing.drawn = () => answerDrawings(layer.store.allRecords())
      notebook.drawing.changed = changed
      notebook.drawing.onLayout = later
      notebook.drawing.review = on => {
        if (on) { tool = book.getCurrentToolId(); book.setCurrentTool('select') }
        else book.setCurrentTool(tool)
        reviewing.set(on)
      }
      for (const shape of ink()) {
        const at = inAnswer(shape)
        if (at && (at.dx === undefined || fresh.has(shape.id))) putIn(shape, at.id, true)
      }
      fresh.clear()
      const places = new Map<string, Point | null>(), heights: Record<string, number> = {}
      const moved: TLShape[] = [], held = new Set<unknown>(), wide = new Set<string>()
      for (const shape of ink()) {
        const at = inAnswer(shape)
        if (!at || at.dx === undefined || at.dy === undefined) continue
        if (!places.has(at.id)) {
          const place = notebook.drawing.place(at.id, true)
          places.set(at.id, place && notebook.onCanvas(place))
        }
        const from = places.get(at.id)
        if (!from) continue
        let x = from.x + at.dx, y = from.y + at.dy
        const words = at.on && notebook.drawing.follow(at.id, at.on, notebook.scale)
        // Somebody is writing in the words it is on.
        if (at.on && words === undefined) { heights[at.id] ??= 0; continue }
        if (words?.wide) { wide.add(at.id); heights[at.id] ??= 0; continue }
        if (words) {
          words.nodes.forEach(node => held.add(node))
          const corner = notebook.onCanvas(words)
          x = corner.x + at.on!.x; y = corner.y + at.on!.y
          heights[at.id] ??= 0
          if (words.on) layer.run(() => put(shape, { ...at, on: words.on }), { history: 'ignore' })
        } else if (at.on) layer.run(() => put(shape, { id: at.id, dx: at.dx, dy: at.dy }), { history: 'ignore' })
        const bounds = layer.getShapePageBounds(shape)
        if (bounds && !words && window.innerWidth <= 600 && notebook.inFrame({ x: x + bounds.maxX - shape.x, y }).x > notebook.width + 8) wide.add(at.id)
        if (bounds && !words) heights[at.id] = Math.max(heights[at.id] ?? 0, (at.dy + bounds.maxY - shape.y) / notebook.scale + 10)
        if (Math.abs(x - shape.x) > 0.5 || Math.abs(y - shape.y) > 0.5) moved.push({ ...layer.getShape(shape.id)!, x, y })
      }
      // Each screen has its own layout, so where the ink lies on this one is not sent to the others.
      if (moved.length) layer.store.mergeRemoteChanges(() => layer.store.put(moved))
      notebook.drawing.unpin(held)
      notebook.drawing.room(heights)
      const hidden = notebook.drawing.pictures([...wide]), known = shownInPictures.get()
      if (hidden.length !== known.size || hidden.some(id => !known.has(id))) shownInPictures.set(new Set(hidden))
    }
    const later = () => { if (!soon) soon = window.setTimeout(settle, 40) }

    const answerUnder = (point: Point) => {
      const notebook = notebookIn(book, page)
      if (!notebook) return null
      const { x, y } = notebook.inFrame(point)
      return notebook.drawing.answerAt(x, y)
    }
    // The panel to choose from is the page's, and the pen is the layer's.
    book.setStyleForNextShapes(DefaultSizeStyle, 's')
    const stopSize = react('pen size', () => layer.setStyleForNextShapes(DefaultSizeStyle, book.getStyleForNextShape(DefaultSizeStyle)))
    const stopPen = layer.sideEffects.registerBeforeCreateHandler('shape', (shape, source) => source === 'user' && shape.type === 'draw'
      ? { ...shape, props: { ...shape.props, scale: PEN } } as TLShape : shape)
    const stopCreated = layer.sideEffects.registerAfterCreateHandler('shape', (shape, source) => {
      if (source !== 'user' || !INK.has(shape.type as string) || shape.parentId !== layer.getCurrentPageId()) return
      change(shape)
      // Where a stroke starts is its own origin.
      const id = answerUnder(shape)
      if (id) { fresh.add(shape.id); putIn(shape, id, false) }
      else if (inAnswer(shape)) put(shape, null)
    })
    const stopChanged = layer.sideEffects.registerAfterChangeHandler('shape', (before, after, source) => {
      if (source === 'user') { change(before); change(after) }
      const at = inAnswer(after)
      // Undo brings a stroke's place in its answer back by itself.
      if (source !== 'user' || !at || at.dx === undefined || at.dy === undefined || inAnswer(before) !== at || (before.x === after.x && before.y === after.y)) return
      const [x, y] = [after.x - before.x, after.y - before.y]
      put(after, { ...at, dx: at.dx + x, dy: at.dy + y, ...(at.on ? { on: { ...at.on, x: at.on.x + x, y: at.on.y + y } } : {}) })
    })
    const stopDeleted = layer.sideEffects.registerAfterDeleteHandler('shape', (shape, source) => { if (source === 'user') change(shape) })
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
    const release = (event: PointerEvent) => {
      later()
      const picking = layer.isIn('select')
      carrying = null
      if (!event.isPrimary || !picking) return
      if (event.type === 'pointerup') pointer = layer.screenToPage({ x: event.clientX, y: event.clientY })
      const id = pointer && answerUnder(pointer)
      notebookIn(book, page)?.drawing.over()
      const { touch, selected, places } = held
      // Once tldraw has put it down. What was carried is what is somewhere else:
      // a quick drag can be over before there was anything to see of it.
      requestAnimationFrame(() => {
        if (layer.isDisposed) return
        const before = new Map(places.map(shape => [shape.id, shape]))
        const carried = layer.getSelectedShapes().filter(shape => {
          const was = before.get(shape.id)
          // Only carried: made bigger or turned, it stays where it belongs.
          return was && INK.has(shape.type as string) && was.props === shape.props && was.rotation === shape.rotation && (Math.abs(was.x - shape.x) > 0.5 || Math.abs(was.y - shape.y) > 0.5)
        })
        // A finger brushing over ink nobody had selected does not take it along.
        if (touch && carried.some(shape => !selected.includes(shape.id))) { layer.store.put(carried.map(shape => before.get(shape.id)!)); return }
        for (const shape of carried) {
          // In the same answer too: it may have been put on other words.
          if (id) putIn(shape, id, true)
          else if (inAnswer(shape)) put(shape, null)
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
      shownInPictures.set(new Set())
      reviewing.set(false)
      stopSize(); stopPen(); stopCreated(); stopChanged(); stopDeleted(); stopListening()
      window.removeEventListener('pointermove', follow, true)
      window.removeEventListener('pointerdown', hold, true)
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', release, true)
    }
  }, [layer, book, page])
}
