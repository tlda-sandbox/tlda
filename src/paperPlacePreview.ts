import type { ResolvedRef } from './docLinks'
import { getDeviceId, getHumanId, isDeviceReady } from './fleet/fleet-data.mjs'
import { pdfToCanvas } from './synctexAnchor'
import { dispatchManagedAnnotationViewerRequest } from './wm/annotation-viewer-surface'

/** How much of the page's height the preview is asked to show. */
const SHOWN = 0.3

type Page = Parameters<typeof pdfToCanvas>[3][number]

/**
 * The part of the page to ask the viewer for, centred on the place. The viewer
 * leaves room above it, so the place itself lands below the window's middle. A
 * place with no height on its page asks for the middle of the page.
 */
export function paperPlaceBounds({ page, pdfY }: Pick<ResolvedRef, 'page' | 'pdfY'>, pages: Page[]) {
  const bounds = pages[page - 1]?.bounds
  if (!bounds) return null
  const middle = pdfY == null ? bounds.y + bounds.height / 2 : pdfToCanvas(page, 0, pdfY, pages)!.y
  const h = bounds.height * SHOWN
  return { x: bounds.x, y: middle - h / 2, w: bounds.width, h }
}

/** Show the place `link` names in the viewer, beside the link. */
export function previewPaperPlace({ link, place, pages, from, pinned = false }: {
  link: HTMLElement
  place: Pick<ResolvedRef, 'page' | 'pdfY'>
  pages: Page[]
  /** The panel or note the link is in. */
  from: string
  pinned?: boolean
}) {
  const bounds = paperPlaceBounds(place, pages)
  if (!bounds) return
  const { left, top, right, bottom, width, height } = link.getBoundingClientRect()
  const label = link.textContent?.trim() || `p.${place.page}`
  dispatchManagedAnnotationViewerRequest({
    surfaceKey: `${from}:doc-link:${label}:${place.page}:${place.pdfY ?? 'page'}`,
    bounds,
    shapeIds: [],
    label,
    chipRect: { left, top, right, bottom, width, height },
    owner: isDeviceReady() ? { userId: getHumanId(), deviceId: getDeviceId() } : { userId: '', deviceId: '' },
    source: `${from}:doc-link:${link.dataset.refValue || label}`,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    pinned,
  })
}
