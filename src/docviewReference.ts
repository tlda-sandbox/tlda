import type { Editor, TLShapeId } from 'tldraw'
import { beginJump } from './canvasJump'
import type { BuildError } from './useYjsSync'
import { loadLookup } from './synctexLookup'
import { lookupSourceLine, pdfToEditorCanvas, SYNCTEX_VIEWBOX_OFFSET } from './synctexAnchor'
import { PDF_HEIGHT } from './layoutConstants'
import { buildErrorReferenceFromPosition, updateReferenceDocviews as updateOwnedReferenceDocviews } from '../shared/docview-reference.mjs'
import { isMyFleetShape } from './shapes/fleet-ownership'
import { readingLeft } from './paperReadingWidth'

export interface DocviewReference {
  label: string
  page: number
  yTop: number
  yBottom: number
  title: string
}

export function updateReferenceDocviews(editor: Editor, reference: DocviewReference): number {
  return updateOwnedReferenceDocviews(editor, reference, isMyFleetShape)
}

/**
 * On a touch screen the panel a reference opens in can be mostly off the side,
 * so that pressing the reference seems to do nothing. Slide it into view, with
 * as much of the paper as there is room for. The Back arrow slides back.
 */
export function showReferencePanel(editor: Editor) {
  if (!window.matchMedia?.('(pointer: coarse)').matches) return
  const left = readingLeft(editor), right = editor.getViewportScreenBounds().maxX - 2
  const panels = [...document.querySelectorAll('.fleet-hud-wrap .fleet-docview')]
    .map(panel => panel.getBoundingClientRect()).filter(({ width }) => width)
  if (!panels.length || panels.some(panel => panel.left >= left - 1 && panel.right <= right + 1)) return
  // The one nearest the paper, whichever side it is on.
  const [panel] = panels.sort((a, b) => Math.min(Math.abs(a.right), Math.abs(a.left - right)) - Math.min(Math.abs(b.right), Math.abs(b.left - right)))
  const dx = panel.left < left ? left - panel.left : right - panel.right
  const { x, y, z } = editor.getCamera()
  beginJump(editor).setCamera({ x: x + dx / z, y, z }, { animation: { duration: 200 } })
}

/**
 * Take the reader to a place in a paper, a third of the way down the screen,
 * for a reference with no viewer to show it in. The page keeps its place across
 * the screen, so a phone's fit to the text survives the move.
 */
export function goToPaperReference(editor: Editor, pageShapeId: TLShapeId, yTop: number): boolean {
  const target = editor.getShapePageBounds(pageShapeId)
  if (!target) return false
  const view = editor.getViewportPageBounds()
  const y = target.y + yTop / PDF_HEIGHT * target.h
  const from = editor.getCurrentPageShapes()
    .filter(shape => (shape.type as string) === 'svg-page')
    .flatMap(shape => editor.getShapePageBounds(shape.id) ?? [])
    .find(page => page.containsPoint(view.center))
  beginJump(editor).centerOnPoint({
    x: from ? target.x + view.center.x - from.x : target.center.x,
    y: y + view.h / 6,
  }, { animation: { duration: 300 } })
  return true
}

export async function showBuildErrorInReferenceDocviews(
  editor: Editor,
  projectName: string,
  error: Pick<BuildError, 'file' | 'line' | 'message'>,
): Promise<boolean> {
  if (!error.file || error.line == null) return false
  const entry = lookupSourceLine(await loadLookup(projectName), error.file, error.line)
  const reference = buildErrorReferenceFromPosition(error, entry, {
    viewboxOffset: SYNCTEX_VIEWBOX_OFFSET,
    pageHeight: PDF_HEIGHT,
  }) as DocviewReference | null
  if (!reference) return false
  if (updateReferenceDocviews(editor, reference) > 0) return true
  // No ref docview is open: go to the place on the canvas instead, as a
  // reference clicked in chat does. A click on a located error must arrive
  // somewhere.
  const at = entry ? pdfToEditorCanvas(editor, entry.page, entry.x, entry.y) : null
  if (!at) return false
  beginJump(editor).centerOnPoint({ x: at.canvasX, y: at.canvasY }, { animation: { duration: 300 } })
  return true
}
