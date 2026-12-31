import { useCallback, useState } from 'react'
import type { Editor } from 'tldraw'
import { ApplicationDocumentEditor } from '../ApplicationDocumentEditor'
import type { SvgDocument } from '../loaders/types'
import { PAGES_FROM } from '../activeConfig'
import { IS_APP_DOCUMENT_ROUTE } from '../documentControlRoute'
import { presentationPageIndex, presentationRoute, routedHomeworkHandoutUrl } from '../presentationRoute'
import { WorkshopEffectsContext } from '../workshopEffects'
import { LayersContext } from './layersContext'
import { useDocumentLayers } from './useDocumentLayers'
import './DocumentWithLayers.css'

type DocumentWithLayersProps = {
  document: SvgDocument
  roomId: string
  initialCamera?: { x: number; y: number; z: number }
  onEditorMount?: (editor: Editor | null) => void
}

export function DocumentWithLayers(props: DocumentWithLayersProps) {
  const { document, roomId, initialCamera } = props
  const route = IS_APP_DOCUMENT_ROUTE && PAGES_FROM !== 'files'
    ? presentationRoute(window.location.pathname, window.location.search)
    : null
  const page = route ? document.pages[presentationPageIndex(route, document.pages)] : undefined
  if (routedHomeworkHandoutUrl(route, document.name, page, window.location.origin)) {
    return <WorkshopEffectsContext.Provider value={false}>
      <div className="documentWithLayers">
        <ApplicationDocumentEditor document={document} roomId={roomId} initialCamera={initialCamera} handoutPreview />
      </div>
    </WorkshopEffectsContext.Provider>
  }
  return <SyncedDocumentWithLayers {...props} />
}

/**
 * An ordinary document or deck, with the reader's layers over it.
 *
 * The layers UI looked like draft mode, and the control was not the cause: on
 * this surface the real one could not render at all. It needs the layers, the
 * layers hung off the book context, and `App` renders anything whose format is
 * not `book` through `SvgDocumentEditor` directly — so `useLayers()` was null,
 * the control returned null, and the only things left in the pills row were the
 * two draft-mode pills.
 *
 * A book already had this. Everything here is the same call a book makes.
 */
function SyncedDocumentWithLayers({
  document,
  roomId,
  initialCamera,
  onEditorMount,
}: DocumentWithLayersProps) {
  // The editor comes from the thing we are rendering, and the layers need it to
  // know which canvas holds the common layer — so it is held here and passed on
  // to the original caller unchanged.
  const [documentEditor, setDocumentEditor] = useState<Editor | null>(null)
  const handleEditorMount = useCallback((editor: Editor | null) => {
    setDocumentEditor(editor)
    onEditorMount?.(editor)
  }, [onEditorMount])

  const { layersValue, annotationsHidden, overlays } = useDocumentLayers({
    roomId,
    documentEditor,
  })

  return (
    <LayersContext.Provider value={layersValue}>
      {/* The overlays are `position: absolute; inset: 0`, so they need a
          positioned ancestor to size against. A book gives them `.book-viewer`;
          this is the same thing for a document rendered on its own. */}
      <div className="documentWithLayers">
        <ApplicationDocumentEditor
          document={document}
          roomId={roomId}
          initialCamera={initialCamera}
          annotationsHidden={annotationsHidden}
          onEditorMount={handleEditorMount}
        />
        {overlays}
      </div>
    </LayersContext.Provider>
  )
}
