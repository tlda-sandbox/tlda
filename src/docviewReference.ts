import type { Editor, TLShapeId } from 'tldraw'
import { beginJump } from './canvasJump'
import type { BuildError } from './useYjsSync'
import { loadLookup } from './synctexLookup'
import { lookupSourceLine, pdfToEditorCanvas, SYNCTEX_VIEWBOX_OFFSET } from './synctexAnchor'
import { PDF_HEIGHT } from './layoutConstants'
import { buildErrorReferenceFromPosition, updateReferenceDocviews as updateOwnedReferenceDocviews } from '../shared/docview-reference.mjs'
import { isMyFleetShape } from './shapes/fleet-ownership'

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

/** Whether a viewer of ours has at least half of itself on screen, across and down, to show a reference in. */
export function referenceViewerOnScreen() {
  const half = (start: number, end: number, screen: number) => Math.min(end, screen) - Math.max(start, 0) >= (end - start) / 2
  return [...document.querySelectorAll('.fleet-hud-wrap .fleet-docview')].map(viewer => viewer.getBoundingClientRect())
    .some(({ left, right, top, bottom }) => right > left && half(left, right, window.innerWidth) && half(top, bottom, window.innerHeight))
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
