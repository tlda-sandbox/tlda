/**
 * Ties a finished pen line to the printed words it is under or through, or a
 * ring to those it is around, in the
 * same tags a highlight has, so `remapHighlights` can take it with them.
 *
 * Everything else drawn with the pen is left alone, and so is a line drawn
 * before this: which words it was meant for can no longer be told.
 */
import type { Editor, JsonObject, TLShapeId } from 'tldraw'
import { htmlReadyAnchorContext } from './htmlSourceAnchors'
import { htmlWordTags, isShown } from './htmlSelection'
import { findSourceLinesFromBounds } from './highlighterSnap'
import { PaperLetters } from './highlightRemap'
import { measureLetters } from './paperLetters'
import { readPaperPageSvg } from './pageSvgCache'
import { besideWords, couldBeLine, isRing, isTiedToWords, partOfDrawing, sameInk, strokeInk, wordsMarked, wordsRinged, type Box, type Ink } from './penLines'
import { anchoredSourceLocation, normalizeSourceFile } from './sourceLocation'
import type { SvgDocument } from './svgDocumentLoader'

const TAGS = ['highlightText', 'highlightedText', 'highlightLines', 'sourceLines', 'anchoredRects', 'letters', 'glowRects', 'pageShapeId', 'htmlPageShapeId', 'sourceDetached', 'ringed']

/** Near enough above or on it for the ink to be about it. */
const beside = (box: Box, ink: Box) => box.x < ink.x + ink.w && box.x + box.w > ink.x && box.y < ink.y + ink.h && box.y + box.h * 2 > ink.y

/** The words on rendered pages around some ink: each word of text, and each formula whole. */
function renderedWords(editor: Editor, ink: Box) {
  // Text can hang a little outside the block it is in.
  const near = { x: ink.x - 60, y: ink.y - 60, w: ink.w + 120, h: ink.h + 120 }
  for (const page of editor.getCurrentPageShapes()) {
    if ((page.type as string) !== 'html-page') continue
    const bounds = editor.getShapePageBounds(page.id)
    const context = bounds && beside(bounds, ink) ? htmlReadyAnchorContext(page as unknown as Parameters<typeof htmlReadyAnchorContext>[0]) : null
    if (!context?.doc.body) continue
    const { doc, pageX, pageY } = context, across = context.pageW / context.iframeW, down = context.pageH / context.iframeH
    const onCanvas = (rect: DOMRect): Box => ({ x: pageX + rect.left * across, y: pageY + rect.top * down, w: rect.width * across, h: rect.height * down })
    const range = doc.createRange(), words: Box[] = []
    const formula = '.katex, mjx-container, .MathJax'
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, node => {
      if (node.nodeType === 3) return node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
      const box = onCanvas((node as Element).getBoundingClientRect())
      // Every other slide, and most of this one. This runs after each stroke.
      if (box.w > 0 && box.h > 0 && !beside(box, near)) return NodeFilter.FILTER_REJECT
      if ((node as Element).matches('script, style, svg, aside.notes')) return NodeFilter.FILTER_REJECT
      if ((node as Element).matches(formula)) {
        if (beside(box, ink) && isShown(node as Element)) words.push(box)
        return NodeFilter.FILTER_REJECT
      }
      return NodeFilter.FILTER_SKIP
    })
    while (walker.nextNode()) {
      const text = walker.currentNode as Text
      range.selectNodeContents(text)
      if (!beside(onCanvas(range.getBoundingClientRect()), ink) || !isShown(text.parentElement!)) continue
      for (const word of text.data.matchAll(/\S+/g)) {
        range.setStart(text, word.index)
        range.setEnd(text, word.index + word[0].length)
        words.push(...Array.from(range.getClientRects(), onCanvas).filter(box => box.w > 0 && beside(box, ink)))
      }
    }
    if (words.length) return { page, words }
  }
  return null
}

const around = (boxes: Box[]): Box => {
  const x = Math.min(...boxes.map(box => box.x)), y = Math.min(...boxes.map(box => box.y))
  return { x, y, w: Math.max(...boxes.map(box => box.x + box.w)) - x, h: Math.max(...boxes.map(box => box.y + box.h)) - y }
}

/** The words some ink marks, for each line of text they are on. */
function wordsOf(ink: Ink[], words: Box[]): { rows: number[][]; ringed: boolean } | null {
  const ringed = wordsRinged(ink, words)
  if (ringed) return { rows: ringed, ringed: true }
  const line = wordsMarked(ink, words)
  return line && { rows: [line], ringed: false }
}

function tagsOnRenderedPage(editor: Editor, ink: Ink[], box: Box): Record<string, unknown> | null {
  const found = renderedWords(editor, box)
  const marked = found && wordsOf(ink, found.words)
  if (!found || !marked) return null
  const rows = marked.rows.map(row => around(row.map(at => found.words[at]))), words = around(rows), first = rows[0], last = rows.at(-1)!
  // Along the middle of the words, clear of the lines above and below.
  const tags = htmlWordTags(editor, found.page.id, { minX: words.x + 0.5, maxX: words.x + words.w - 0.5, minY: first.y + first.h * 0.45, maxY: last.y + last.h * 0.55 })
  return tags && { ...tags, ...(marked.ringed ? { ringed: true } : {}) }
}

async function tagsOnPaper(editor: Editor, document: SvgDocument, ink: Ink[], box: Box): Promise<Record<string, unknown> | null> {
  const index = document.pages.findIndex(({ shapeId }) => {
    const bounds = editor.getShapePageBounds(shapeId), x = box.x + box.w / 2, y = box.y + box.h / 2
    return bounds && x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y < bounds.maxY
  })
  if (index < 0) return null
  const paper = new PaperLetters(editor, document, page => readPaperPageSvg(editor, document, page), measureLetters)
  const words = await paper.wordsNear(index, box)
  const marked = wordsOf(ink, words.map(word => word.rect))
  if (!marked) return null
  const rows = marked.rows.map(row => row.map(at => words[at])), chosen = rows.flat()
  const lines = rows.map(row => row.map(word => word.text).join(' ')), text = lines.join(' ')
  const ties = await Promise.all(rows.map((row, i) => paper.tie(index, lines[i], around(row.map(word => word.glow)))))
  if (!ties.every(tie => tie !== null)) return null
  const found = { letters: ties.flatMap(tie => tie.letters), anchoredRects: ties.flatMap(tie => tie.anchoredRects), glowRects: ties.flatMap(tie => tie.glowRects) }
  const line = around(found.anchoredRects), y = line.y + line.h * 0.55
  const sourceLines = await findSourceLinesFromBounds(document.name, { minX: line.x, minY: line.y, maxX: line.x + line.w, maxY: line.y + line.h }, editor, text,
    [{ x: line.x, y }, { x: line.x + line.w, y }], chosen.map(word => ({ text: word.text, x: word.glow.x, y: word.baseline, w: word.glow.w })), document.targets)
  const first = sourceLines.find(source => source.anchored && source.highlighted)
  const place = first?.anchored ? anchoredSourceLocation(first.file, first.line) : null
  return {
    highlightText: text,
    highlightLines: lines,
    sourceLines,
    ...(place?.anchored ? { sourceAnchor: { ...place, file: normalizeSourceFile(place.file), ...(first?.content ? { content: first.content } : {}) } } : {}),
    pageShapeId: document.pages[index].shapeId,
    projectName: document.name,
    sourceDetached: false,
    ...(marked.ringed ? { ringed: true } : {}),
    ...found,
  }
}

/** Ties a finished pen stroke to the words it marks, or unties one that no longer marks any. */
export async function tiePenLine(editor: Editor, id: TLShapeId, document: SvgDocument): Promise<void> {
  const shape = editor.getShape(id)
  if (shape?.type !== 'draw' || shape.meta.diffTrigger || (shape.meta.onEmbedded as { version?: string } | undefined)?.version) return
  const pieces = strokeInk(editor, shape), ink = pieces.flat()
  let tags: Record<string, unknown> | null = null
  if (couldBeLine(ink) || isRing(ink)) {
    const box = around(ink.map(({ x, y }) => ({ x, y, w: 0, h: 0 })))
    tags = tagsOnRenderedPage(editor, ink, box) ?? await tagsOnPaper(editor, document, ink, box)
    if (tags && !tags.ringed && (!besideWords(pieces, tags.anchoredRects as Box[]) || partOfDrawing(editor, shape, tags.anchoredRects as Box[]))) tags = null
  }
  if (editor.isDisposed || (!tags && !isTiedToWords(shape))) return
  const now = editor.getShape(id)
  if (now?.type !== 'draw') return
  if (!sameInk(now, shape)) {
    // Changed while its words were looked up, by the end of the stroke, say, or
    // a rebuild. One that a reader is moving has its turn when they let go.
    if (!editor.inputs.getIsPointing() || editor.getCurrentToolId() !== 'select') await tiePenLine(editor, id, document)
    return
  }
  // Tying is not something a reader did, so undo passes over it.
  editor.run(() => editor.store.update(id, record => {
    const meta = { ...record.meta }
    for (const tag of TAGS) delete meta[tag]
    return { ...record, meta: { ...meta, ...tags as JsonObject | null } }
  }), { history: 'ignore' })
}
