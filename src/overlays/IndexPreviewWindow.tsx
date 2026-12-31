/**
 * The preview window on the project index, which has no canvas: a place that
 * comes in a frame opens here, and Go opens its page in a new browser tab.
 */
import { useState } from 'react'
import { appendToken } from '../authToken'
import { asEditorContextValue, createIndexEditor } from '../fleet/index-editor'
import { documentPreviewTarget, slidePreviewTarget } from '../fleet/reference-preview.mjs'
import type { AnnotationViewerFrame } from '../wm/annotation-viewer-surface'
import { PreviewWindow, type ViewerData } from './PreviewWindow'

/** A Markdown file shared from disk has no page of its own to open. */
const hasPage = (frame: AnnotationViewerFrame) => frame.mode === 'paper' || frame.mode === 'source'
  || !!(slidePreviewTarget(frame.href, window.location.href) || documentPreviewTarget(frame.href, window.location.href))

async function openInTab({ frame }: ViewerData): Promise<'closed'> {
  window.open(appendToken(new URL(frame!.href, window.location.href).toString()), '_blank', 'noopener,noreferrer')
  return 'closed'
}

export function IndexPreviewWindow() {
  const [editor] = useState(() => asEditorContextValue(createIndexEditor()))
  return <div className="managed-surface-overlay-owner">
    <PreviewWindow editor={editor} goToFrame={openInTab} canGoToFrame={hasPage} />
  </div>
}
