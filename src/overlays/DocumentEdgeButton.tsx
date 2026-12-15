import type { KeyboardEvent } from 'react'
import { stopEventPropagation, useEditor, useValue } from 'tldraw'
import type { SvgDocument } from '../svgDocumentLoader'
import { documentEdgeButton } from '../spatial-document-layout.mjs'
import { spatialNavigationDocuments, SPATIAL_MAP_ZOOM } from '../spatialDocumentWorld'

function keepActivationOnButton(event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
}

export function DocumentEdgeButton({ document }: { document: SvgDocument }) {
  const editor = useEditor()
  const documents = useValue('return button documents', () => {
    // The paper and its companion columns share a canvas, but only the
    // paper's own pages determine where the reader returns.
    const primaryPageIds = new Set(document.pages.map(page => page.shapeId))
    return spatialNavigationDocuments(editor, primaryPageIds)
  }, [editor, document])
  const button = useValue('document edge button', () => {
    const zoom = editor.getZoomLevel()
    if (zoom <= SPATIAL_MAP_ZOOM) return null
    return documentEdgeButton(documents, editor.getViewportPageBounds(), zoom)
  }, [editor, documents])

  if (!button) return null
  const up = button.direction === 'up'
  return (
    <button type="button" data-document-edge-button={button.direction}
      onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
      onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}
      onKeyDownCapture={keepActivationOnButton} onKeyUpCapture={keepActivationOnButton}
      onClick={event => {
        event.stopPropagation()
        const { x, z } = editor.getCamera()
        editor.setCamera({ x, y: button.cameraY, z })
      }}
      style={{
        position: 'absolute', left: button.x, transform: 'translateX(-50%)',
        top: up ? 'calc(16px + env(safe-area-inset-top))' : undefined,
        bottom: up ? undefined : 'calc(16px + env(safe-area-inset-bottom))',
        pointerEvents: 'auto', cursor: 'pointer', whiteSpace: 'nowrap',
        padding: '6px 12px', borderRadius: 8, border: '1px solid var(--border)',
        background: 'var(--surface)', color: 'var(--text-bright)',
        boxShadow: '0 2px 6px var(--shadow-lg)', fontSize: 13, fontWeight: 600, lineHeight: '18px',
      }}
    >
      {up ? 'Go up to document' : 'Go down to document'}
    </button>
  )
}
