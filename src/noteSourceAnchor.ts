/**
 * The one place a sticky note gets its source anchor.
 *
 * Every note is anchored where it lands, at the moment it is created, by the
 * creator that places it — the note tool, the voice tool, and every drop path.
 * Resolve first, then create: a note is never written to the store without its
 * anchor and then repaired afterwards, because nothing observes or retries that
 * repair (the defect this replaced in VoiceNoteTool).
 */
import type { Editor } from 'tldraw'
import { markSlideMeta, type MarkSlide } from './slideMarks'
import { currentDocumentInfo } from './svgDocumentLoader'
import { annotationSourceAnchorAtCanvasPoint, linePlace, resolveAnnotationSourceAnchor, type AnnotationSourceAnchor } from './annotationSourceAnchor'

/**
 * Meta fragment carrying the note's anchor and where its line is, to spread into `meta` at creation.
 * Empty when there is no document loaded or the point resolves to no source —
 * an absent anchor, not a false one.
 */
export async function noteSourceAnchorMeta(
  editor: Editor,
  x: number,
  y: number,
): Promise<{ sourceAnchor?: AnnotationSourceAnchor; anchorCanvasY?: number; anchorBuild?: string; anchorSlide?: MarkSlide }> {
  if (!currentDocumentInfo) return {}
  try {
    const anchor = await annotationSourceAnchorAtCanvasPoint(editor, currentDocumentInfo, x, y)
    if (!anchor) return markSlideMeta(editor, x, y)
    const line = await resolveAnnotationSourceAnchor(editor, currentDocumentInfo, anchor)
    return { sourceAnchor: anchor, ...markSlideMeta(editor, x, y), ...(line?.anchored ? linePlace(editor, line.canvasY) : {}) }
  } catch (e) {
    console.warn('[Anchor] note source anchor lookup failed:', (e as Error).message)
    return {}
  }
}

export function annotationAnchorLabel(anchor: AnnotationSourceAnchor): string {
  if (anchor.anchored === false) return anchor.reason
  return `${anchor.file}:${anchor.line}`
}
