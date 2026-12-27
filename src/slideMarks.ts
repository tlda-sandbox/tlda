/**
 * Marks on a deck go where their slide goes.
 *
 * Slides sit side by side on the canvas (one under another in the Writing
 * arrangement), so adding or removing a slide shifts every later one. Each mark
 * records the slide it is on and where that slide was. After a rebuild the mark
 * moves by as much as the slide did, whether or not it is tied to a line; what
 * follows a line within the slide is then `remapAnnotations`'s and
 * `remapHighlights`'s work.
 */
import type { Editor, JsonObject, TLShape, TLShapePartial } from 'tldraw'
import { blockWords, htmlReadyAnchorContext } from './htmlSourceAnchors'

const MARKS = new Set(['draw', 'highlight', 'arrow', 'geo', 'text', 'line', 'math-note', 'inline-doc', 'group'])
const SLIDE_WORDS = 120

export type MarkSlide = {
  pageShapeId: string
  /** The slide's own id, which comes from its title, and how the text under its title starts: either is enough to know it by. */
  id: string
  words: string
  n: number
  x: number
  y: number
}
type Slide = MarkSlide & { w: number; h: number }
type SlideMeta = {
  anchorSlide?: MarkSlide
  anchorCanvasX?: number
  anchorCanvasY?: number
  anchoredRects?: Array<{ x: number; y: number; w: number; h: number }>
  onEmbedded?: { version?: string | null }
  anchorLocked?: boolean
  diffTrigger?: unknown
}

/** The slides of every deck this window has drawn, by the deck's page. */
function drawnSlides(editor: Editor): Map<string, Slide[]> {
  const decks = new Map<string, Slide[]>()
  for (const shape of editor.getCurrentPageShapes()) {
    const page = shape as unknown as { id: string; type: string; props: { url?: string; source?: string } }
    if (page.type !== 'html-page' || !page.props.url?.includes('_tldaDeck=1')) continue
    const context = htmlReadyAnchorContext(page)
    if (!context) continue
    const [across, down] = [context.pageW / context.iframeW, context.pageH / context.iframeH]
    const slides = Array.from(context.doc.querySelectorAll<HTMLElement>('.scroll-page')).map((el, n) => {
      const box = el.getBoundingClientRect()
      // Read only for the slides that are asked about. Searching a slide full of
      // formulas takes milliseconds, and this runs as each pen stroke starts.
      let known: Pick<MarkSlide, 'id' | 'words'> | undefined
      const know = () => {
        const title = el.querySelector('h1, h2, h3')
        const words = blockWords(el).slice(title ? blockWords(title).length : 0)
        return { id: el.querySelector('section[id]')?.id ?? '', words: words.trim().slice(0, SLIDE_WORDS).trim() }
      }
      return {
        pageShapeId: page.id, n,
        get id() { return (known ??= know()).id },
        get words() { return (known ??= know()).words },
        x: context.pageX + box.left * across, y: context.pageY + box.top * down, w: box.width * across, h: box.height * down,
      }
    })
    if (slides.length) decks.set(page.id, slides)
  }
  return decks
}

/** The slide a mark is on, or beside within one slide's size. */
function slideUnder(decks: Map<string, Slide[]>, x: number, y: number): MarkSlide | null {
  let best: { slide: Slide; away: number } | null = null
  for (const slide of [...decks.values()].flat()) {
    const away = Math.hypot(Math.max(slide.x - x, 0, x - slide.x - slide.w), Math.max(slide.y - y, 0, y - slide.y - slide.h))
    if (away <= Math.max(slide.w, slide.h) && (!best || away < best.away)) best = { slide, away }
  }
  if (!best) return null
  const { w: _w, h: _h, ...slide } = best.slide
  return slide
}

/** What a new mark at a point records about its slide. */
export function markSlideMeta(editor: Editor, x: number, y: number): { anchorSlide?: MarkSlide } {
  const anchorSlide = slideUnder(drawnSlides(editor), x, y)
  return anchorSlide ? { anchorSlide } : {}
}

/** The slide a mark was on, as the deck is now, or null if it can't be told. */
export function sameSlide(slides: Slide[], was: MarkSlide): Slide | null {
  // An untitled slide is given a number for an id, which other slides take.
  const named = !!was.id && !/^(section|slide)(-\d+)?$/.test(was.id)
  let best: { slide: Slide; score: number; away: number } | null = null
  for (const slide of slides) {
    // Its words count for more: two slides of one title swap ids when a third
    // is added before them.
    const score = (was.words && slide.words === was.words ? 3 : 0) + (named && slide.id === was.id ? 2 : 0)
    const away = Math.abs(slide.n - was.n)
    if (score && (!best || score > best.score || (score === best.score && away < best.away))) best = { slide, score, away }
  }
  return best?.slide ?? null
}

function marksOnPage(editor: Editor): TLShape[] {
  return editor.getCurrentPageShapes().filter(shape => {
    const meta = shape.meta as SlideMeta
    return MARKS.has(shape.type) && shape.parentId === editor.getCurrentPageId() && !meta.onEmbedded?.version && !meta.anchorLocked && !meta.diffTrigger
      // An arrow tied to other shapes follows them.
      && !(shape.type === 'arrow' && editor.getBindingsFromShape(shape.id, 'arrow').length)
  })
}

function write(editor: Editor, updates: TLShapePartial[]) {
  if (updates.length) editor.run(() => editor.updateShapes(updates), { history: 'ignore' })
}

const placed = (a: MarkSlide, b: MarkSlide) => Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1
const same = (a: MarkSlide, b: MarkSlide) => placed(a, b) && a.pageShapeId === b.pageShapeId && a.id === b.id && a.words === b.words && a.n === b.n

/** Moves each mark by as much as its slide moved. One that has no slide recorded gets the one it is on, and stays. */
export function moveMarksWithSlides(editor: Editor) {
  const decks = drawnSlides(editor)
  if (!decks.size) return
  const updates: TLShapePartial[] = []
  for (const shape of marksOnPage(editor)) {
    const meta = shape.meta as SlideMeta
    const was = meta.anchorSlide
    const bounds = was ? null : editor.getShapePageBounds(shape.id)
    const found = was ? sameSlide(decks.get(was.pageShapeId) ?? [], was) : bounds && slideUnder(decks, bounds.midX, bounds.midY)
    if (!found || (was && same(was, found))) continue
    const { pageShapeId, id, words, n, x, y } = found
    const [dx, dy] = was && !placed(was, found) ? [x - was.x, y - was.y] : [0, 0]
    updates.push({
      id: shape.id,
      type: shape.type,
      ...(dx || dy ? { x: shape.x + dx, y: shape.y + dy } : {}),
      meta: {
        anchorSlide: { pageShapeId, id, words, n, x, y },
        ...(dx || dy ? {
          ...(meta.anchorCanvasX === undefined ? {} : { anchorCanvasX: meta.anchorCanvasX + dx }),
          ...(meta.anchorCanvasY === undefined ? {} : { anchorCanvasY: meta.anchorCanvasY + dy }),
          ...(meta.anchoredRects ? { anchoredRects: meta.anchoredRects.map(rect => ({ ...rect, x: rect.x + dx, y: rect.y + dy })) as unknown as JsonObject[] } : {}),
        } : {}),
      },
    })
  }
  write(editor, updates)
}

/**
 * Before a deck reloads, records the slide each mark is on now, since a reader
 * can have dragged it to another. Not for one still waiting to follow its slide
 * from an earlier build.
 */
export function recordMarkSlides(editor: Editor) {
  const decks = drawnSlides(editor)
  if (!decks.size) return
  const updates: TLShapePartial[] = []
  for (const shape of marksOnPage(editor)) {
    const was = (shape.meta as SlideMeta).anchorSlide
    const bounds = editor.getShapePageBounds(shape.id)
    const under = bounds && slideUnder(decks, bounds.midX, bounds.midY)
    if (!under || (was && same(was, under))) continue
    const still = was && sameSlide(decks.get(was.pageShapeId) ?? [], was)
    if (was && (!still || !placed(was, still))) continue
    updates.push({ id: shape.id, type: shape.type, meta: { anchorSlide: under } })
  }
  write(editor, updates)
}
