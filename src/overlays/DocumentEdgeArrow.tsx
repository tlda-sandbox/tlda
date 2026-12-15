import { useEditor, useValue } from 'tldraw'
import { documentEdgeArrow } from '../spatial-document-layout.mjs'
import { spatialNavigationDocuments, SPATIAL_MAP_ZOOM } from '../spatialDocumentWorld'

export function DocumentEdgeArrow() {
  const editor = useEditor()
  const documents = useValue('edge arrow documents', () => spatialNavigationDocuments(editor), [editor])
  const arrow = useValue('document edge arrow', () => {
    const zoom = editor.getZoomLevel()
    if (zoom <= SPATIAL_MAP_ZOOM) return null
    return documentEdgeArrow(documents, editor.getViewportPageBounds(), zoom)
  }, [editor, documents])

  if (!arrow) return null
  const up = arrow.direction === 'up'
  return (
    <svg data-document-edge-arrow={arrow.direction} aria-hidden="true"
      width="28" height="28" viewBox="0 0 24 24"
      fill="none" stroke="var(--text-bright)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
      style={{
        position: 'absolute', left: arrow.x, pointerEvents: 'none',
        top: up ? 'calc(16px + env(safe-area-inset-top))' : undefined,
        bottom: up ? undefined : 'calc(16px + env(safe-area-inset-bottom))',
        transform: 'translateX(-50%)',
      }}
    >
      <path d="M12 3v18m-8-8 8 8 8-8" transform={up ? 'rotate(180 12 12)' : undefined} />
    </svg>
  )
}
