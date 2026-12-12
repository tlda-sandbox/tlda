import type { Editor, TLPageId, TLShapeId } from 'tldraw'
import { parseDocPlaceFragment } from '../../shared/doc-place.mjs'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { htmlMarkedElementNear, htmlSlideCanvasBox } from '../htmlSourceAnchors'
import { placeElement, placeStep } from '../slideFramePlace'
import { htmlHeadingPositions } from './htmlPageRegistries'

export type HtmlPageShapeRecord = {
  id: TLShapeId
  x: number
  y: number
  parentId?: TLPageId
  props: { w: number; h: number; url?: string; source?: string }
  meta?: Record<string, unknown>
}

export function isHtmlPageShapeRecord(value: unknown): value is HtmlPageShapeRecord {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { type?: unknown; x?: unknown; y?: unknown; props?: { w?: unknown; h?: unknown } }
  return (
    candidate.type === 'html-page' &&
    typeof candidate.x === 'number' &&
    typeof candidate.y === 'number' &&
    typeof candidate.props?.w === 'number' &&
    typeof candidate.props?.h === 'number'
  )
}

/** Resolve link places from the target's own live document, including deck beats. */
export function htmlLinkPosition(editor: Editor, target: HtmlPageShapeRecord, anchor: string) {
  const place = parseDocPlaceFragment(anchor)
  const heading = place?.kind === 'slide' ? place.slideId : anchor
  const iframe = htmlIframeElements.get(target.id)
  const doc = iframe?.contentDocument
  const element = doc && (place?.kind === 'line'
    ? htmlMarkedElementNear(doc, target.props.source || '', place.file || target.props.source || '', place.line)
    : place ? placeElement(doc, place) : doc.getElementById(heading))
  if (element && doc && iframe) {
    const box = htmlSlideCanvasBox(target, editor.getShapePageBounds(target.id), () => element)
    if (!box && target.props.url?.includes('_tldaDeck=1')) return null
    const section = element.closest('section')
    const reveal = (iframe.contentWindow as (Window & {
      Reveal?: { isReady?: () => boolean; getIndices?: (slide: Element) => { h: number; v?: number } }
    }) | null)?.Reveal
    const at = section && reveal?.isReady?.() ? reveal.getIndices?.(section) : null
    if (place && (box || at)) return {
      y: box ? box.y - target.y : 0,
      centerX: box ? box.x + box.w / 2 : target.x + target.props.w / 2,
      deckPlace: {
        shapeId: target.id,
        indexh: box?.indexh ?? at!.h,
        indexv: box?.indexv ?? at!.v ?? 0,
        step: placeStep(place, element),
      },
    }
    if (place?.kind === 'line' && element.getClientRects().length) {
      const frameRect = iframe.getBoundingClientRect()
      const scale = iframe.clientHeight ? frameRect.height / iframe.clientHeight : 1
      const point = editor.screenToPage({ x: frameRect.left, y: frameRect.top + element.getBoundingClientRect().top * scale })
      return { y: point.y - target.y }
    }
  }
  const y = htmlHeadingPositions.get(target.id)?.[heading]
  return y == null ? null : { y }
}
