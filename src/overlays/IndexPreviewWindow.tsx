/**
 * The preview window on the project index, which has no canvas: a place that
 * comes in a frame opens here, and Go opens its page in a new browser tab.
 */
import { appendToken } from '../authToken'
import { documentPreviewTarget, slidePreviewTarget } from '../fleet/reference-preview.mjs'
import type { AnnotationViewerFrame } from '../wm/annotation-viewer-surface'
import { PreviewWindow, type ViewerData } from './PreviewWindow'

/** A Markdown file shared from disk has no page of its own to open. */
const hasPage = (frame: AnnotationViewerFrame) => frame.mode === 'paper'
  || !!(slidePreviewTarget(frame.href, window.location.href) || documentPreviewTarget(frame.href, window.location.href))

async function openInTab({ frame }: ViewerData): Promise<'closed'> {
  window.open(appendToken(new URL(frame!.href, window.location.href).toString()), '_blank', 'noopener,noreferrer')
  return 'closed'
}

export function IndexPreviewWindow() {
  return <div className="managed-surface-overlay-owner">
    <PreviewWindow goToFrame={openInTab} canGoToFrame={hasPage} />
  </div>
}
