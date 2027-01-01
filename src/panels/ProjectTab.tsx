import { useCallback, useContext, useEffect, useState } from 'react'
import { useEditor, useValue, type TLShapeId } from 'tldraw'
import { ProjectContext, PanelContext } from '../PanelContext'
import { recordPlaceDeparture } from '../placeStack'
import {
  SPATIAL_MAP_ZOOM,
  SPATIAL_MID_ZOOM,
  clearSavedSpatialMapView,
  currentSpatialDocument,
  getSavedSpatialMapView,
  openSpatialDocument,
  saveSpatialMapView,
  spatialWorldBounds,
  spatialWorldDocuments,
  spatialMapActivationSource,
  zoomToSpatialWorld,
} from '../spatialDocumentWorld'
import { selectSpatialWorldNode } from '../spatialDocumentWorldUi'
import { suppressFleetHudCameraTracking } from '../wm/fleet-hud-state'
import { readingPositionStore } from '../readingPositionStore'
import { keepDeckPresentation } from '../deckNavHandshake'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { htmlDocHealth } from '../document-pages/htmlPageRegistries'
import type { DocHealthReport } from '../document-pages/htmlPageRegistries'
import { placeProjectDocument, placedProjectPaths, unplacedProjectDocuments, type ProjectDocument } from '../projectDocumentPlacement'
import { VOICE_TITLE, VOICE_TRANSCRIPT } from '../../shared/voice-transcript.mjs'
import { setCameraForApp } from '../appCameraMoves'
import { isFollowingVoiceTranscript, navigateVoiceTranscript, stopVoiceTranscriptFollow } from '../shapes/voiceTranscriptPage'
import {
  copyLibraryReference,
  insertLibraryReferenceIntoChat,
  insertLibraryEquationIntoDocument,
  insertLibraryReferenceIntoDocument,
  listCanvasLibraryCaptures,
} from '../libraryCaptureClient'
import type { LibraryCaptureItem } from '../../shared/library-capture.mjs'

const transcript = { title: VOICE_TITLE, format: 'markdown', sourceFile: VOICE_TRANSCRIPT, outputFile: VOICE_TRANSCRIPT }

export function ProjectTab({ query = '' }: { query?: string }) {
  const editor = useEditor()
  const project = useContext(ProjectContext)
  const panel = useContext(PanelContext)
  const nodes = useValue(
    'project-tab-spatial-documents',
    () => spatialWorldDocuments(editor, project?.projectName, project?.title),
    [editor, project?.projectName, project?.title],
  )
  const zoom = useValue('project-tab-zoom', () => editor.getZoomLevel(), [editor])
  const followingVoice = useValue('project-tab-voice-follow',
    () => isFollowingVoiceTranscript(editor, project?.projectName), [editor, project?.projectName])
  const [projectDocuments, setProjectDocuments] = useState<ProjectDocument[]>([])
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  useEffect(() => {
    if (!project?.projectName) return
    let active = true
    fetch(`/api/projects/${encodeURIComponent(project.projectName)}/files`)
      .then(response => response.ok ? response.json() : null)
      .then(payload => {
        if (active) setProjectDocuments(Array.isArray(payload?.documents) ? payload.documents : [])
      })
      .catch(() => { if (active) setProjectDocuments([]) })
    return () => { active = false }
  }, [project?.projectName])
  const normalizedQuery = query.trim().toLowerCase()
  // Every row IS an existing map node and opens by node id: selecting a
  // document must never rewrite its shape URL or title, which is what the
  // unplaced-document path does (and must keep doing only for genuinely
  // unplaced documents). The payload only orders rows in server order and
  // never supplies titles — the placed display title is what the user reads,
  // and payload stems would replace it with a basename.
  const payloadOrder = new Map<string, number>()
  for (const [index, document] of projectDocuments.entries()) {
    payloadOrder.set(document.outputFile, index)
    const unprefixed = document.outputFile.replace(/^_book\//, '')
    payloadOrder.set(unprefixed, index)
    payloadOrder.set(`_book/${unprefixed}`, index)
  }
  const orderOf = (path?: string) => {
    if (!path) return Number.MAX_SAFE_INTEGER
    const unprefixed = path.replace(/^_book\//, '')
    return payloadOrder.get(path) ?? payloadOrder.get(unprefixed) ?? payloadOrder.get(`_book/${unprefixed}`) ?? Number.MAX_SAFE_INTEGER
  }
  type ProjectRow = { key: string; title: string; nodeId: string }
  const mapRows: ProjectRow[] = []
  const voice = nodes.find(node => node.documentRef.path === VOICE_TRANSCRIPT)
  const showVoice = project?.projectName && (!normalizedQuery || VOICE_TITLE.toLowerCase().includes(normalizedQuery))
  for (const node of nodes) {
    if (node === voice) continue
    if (node.documentRef.kind !== 'primary' && node.documentRef.kind !== 'materialized' && node.documentRef.kind !== 'shared') continue
    if (node.documentRef.kind !== 'primary' && !node.documentRef.path) continue
    mapRows.push({ key: node.id, title: node.title, nodeId: node.id })
  }
  // A declared root that is not on the map yet is still one of the project's
  // documents, and this panel is a way onto it. The editor places every one on
  // load (projectDocumentPlacement); a row stays here until that has happened.
  const placedPaths = useValue('project-tab-placed-paths',
    () => placedProjectPaths(editor, project?.projectName ?? '', nodes), [editor, project?.projectName, nodes])
  const unplacedDocuments = unplacedProjectDocuments(projectDocuments, placedPaths)
    .filter(document => !normalizedQuery || document.title.toLowerCase().includes(normalizedQuery))
  const visibleProjectRows = mapRows
    .filter(row => !normalizedQuery || row.title.toLowerCase().includes(normalizedQuery))
    .sort((a, b) => {
      const aNode = nodes.find(n => n.id === a.nodeId)
      const bNode = nodes.find(n => n.id === b.nodeId)
      const aPrimary = aNode?.documentRef.kind === 'primary'
      const bPrimary = bNode?.documentRef.kind === 'primary'
      if (aPrimary !== bPrimary) return aPrimary ? -1 : 1
      return orderOf(aNode?.documentRef.path) - orderOf(bNode?.documentRef.path)
    })

  const toggleMap = useCallback(() => {
    const saved = getSavedSpatialMapView(editor)
    if (zoom <= SPATIAL_MAP_ZOOM && saved) {
      editor.setCamera(saved.camera, { animation: { duration: 300 } })
      clearSavedSpatialMapView(editor)
      if (saved.presentation) keepDeckPresentation(editor, saved.presentation.shapeId, saved.presentation.ownerShapeId)
      return
    }
    const bounds = spatialWorldBounds(nodes)
    if (!bounds) return
    saveSpatialMapView(editor, {
      camera: editor.getCamera(),
      sourceNodeId: currentSpatialDocument(editor, nodes)?.id ?? null,
    })
    zoomToSpatialWorld(editor, bounds, nodes.find(node => node.documentRef.kind === 'primary'))
  }, [editor, nodes, zoom])

  const activate = useCallback((nodeId: string) => {
    const node = nodes.find(candidate => candidate.id === nodeId)
    if (!node) return
    const saved = getSavedSpatialMapView(editor)
    const source = spatialMapActivationSource(editor, nodes)
    if (!source) return
    recordPlaceDeparture(editor)
    selectSpatialWorldNode(node.id)
    clearSavedSpatialMapView(editor)
    suppressFleetHudCameraTracking()
    openSpatialDocument(
      editor,
      source,
      node,
      saved?.camera ?? editor.getCamera(),
      readingPositionStore(project?.projectName ?? 'document'),
      saved?.presentation,
    )
    return node
  }, [editor, nodes, project?.projectName])

  const openUnplaced = useCallback((document: ProjectDocument) => {
    if (!project?.projectName) return
    const source = spatialMapActivationSource(editor, nodes)
    if (!source && document !== transcript) return
    const shapeId = placeProjectDocument(editor, project.projectName, document, source)
    const target = spatialWorldDocuments(editor, project.projectName, project.title).find(node => node.id === shapeId)
    if (!target) return
    recordPlaceDeparture(editor)
    selectSpatialWorldNode(target.id)
    clearSavedSpatialMapView(editor)
    suppressFleetHudCameraTracking()
    if (source) openSpatialDocument(editor, source, target, editor.getCamera(), readingPositionStore(project.projectName))
    else editor.centerOnPoint({ x: target.bounds.x + target.bounds.w / 2, y: target.bounds.y + editor.getViewportPageBounds().h / 2 })
    return target
  }, [editor, nodes, project?.projectName, project?.title])

  const handleVoiceControl = (action: 'end' | 'follow') => {
    const name = project?.projectName
    if (!name) return
    if (action === 'follow' && followingVoice) {
      stopVoiceTranscriptFollow(editor)
      return
    }
    const target = voice ? activate(voice.id) : openUnplaced(transcript)
    if (!target) return
    const camera = editor.getCamera()
    const view = editor.getViewportPageBounds()
    const { x, y, w, h } = target.bounds
    if (camera.z <= SPATIAL_MAP_ZOOM) {
      const { w: width } = editor.getViewportScreenBounds()
      const z = Math.max(SPATIAL_MID_ZOOM, Math.min(1, (width - 96) / w))
      setCameraForApp(editor, { x: width / (2 * z) - (x + w / 2), y: 48 / z - y, z })
    } else {
      const offToSide = view.center.x <= x || view.center.x >= x + w
      const offVertically = view.maxY <= y || view.y >= y + h
      if (offToSide || offVertically) {
        editor.centerOnPoint({
          x: offToSide ? x + w / 2 : view.center.x,
          y: offVertically ? y + view.h / 2 : view.center.y,
        })
      }
    }
    navigateVoiceTranscript(editor, name, target.id as TLShapeId, followingVoice ? 'follow' : action)
  }

  return (
    <div className="doc-panel-content project-tab">
      {panel?.onTogglePreviewUpdates && (
        <>
          <button
            type="button"
            className="project-document-row"
            aria-pressed={!!panel.previewUpdatesPaused}
            onClick={panel.onTogglePreviewUpdates}
          >
            {panel.previewUpdatesPaused ? 'Resume preview updates' : 'Pause preview updates'}
          </button>
          {panel.previewUpdatesPaused && (
            <p role="status">
              Preview paused{panel.pendingPreviewVersion ? ' — a newer build is waiting' : ''}. Editing, saving and builds continue.
            </p>
          )}
        </>
      )}
      <ImageRecovery />
      {nodes.length > 0 && (
        <ProjectMapButton
          returning={zoom <= SPATIAL_MAP_ZOOM && !!getSavedSpatialMapView(editor)}
          onNavigate={toggleMap}
        />
      )}
      {showVoice && (
        <div className="project-transcript-row">
          <button
            type="button"
            className={`project-document-row${selectedNodeId === voice?.id ? ' active' : ''}`}
            onClick={() => voice ? activate(voice.id) : openUnplaced(transcript)}
          >
            {VOICE_TITLE}
          </button>
          <button type="button" className="project-transcript-action" aria-label="Go to end of Voice transcript"
            onClick={() => handleVoiceControl('end')}>End</button>
          <button type="button" className="project-transcript-action" aria-label="Follow Voice transcript"
            aria-pressed={followingVoice} onClick={() => handleVoiceControl('follow')}>Follow</button>
        </div>
      )}
      {!showVoice && visibleProjectRows.length === 0 && unplacedDocuments.length === 0 && <div className="panel-empty">No documents found</div>}
      {visibleProjectRows.map(row => (
        <button
          type="button"
          key={row.key}
          className={`project-document-row${selectedNodeId === row.nodeId ? ' active' : ''}`}
          onClick={() => {
            setSelectedNodeId(row.nodeId)
            activate(row.nodeId)
          }}
        >
          {row.title}
        </button>
      ))}
      {unplacedDocuments.map(document => (
        <button
          type="button"
          key={document.sourceFile}
          className="project-document-row"
          onClick={() => openUnplaced(document)}
        >
          {document.title}
        </button>
      ))}
      {project?.projectName && <LibraryCapturesSection projectName={project.projectName} query={normalizedQuery} />}
    </div>
  )
}

function LibraryCapturesSection({
  projectName,
  query,
}: {
  projectName: string
  query: string
}) {
  const [items, setItems] = useState<LibraryCaptureItem[]>([])
  const [feedback, setFeedback] = useState<{ itemId: string; label: string } | null>(null)

  const refresh = useCallback(() => {
    void listCanvasLibraryCaptures(projectName)
      .then(list => setItems(list))
      .catch(() => {})
  }, [projectName])

  useEffect(() => {
    refresh()
    const onSaved = (event: Event) => {
      const detail = (event as CustomEvent<{ project?: string }>).detail
      if (!detail?.project || detail.project === projectName) refresh()
    }
    window.addEventListener('tlda-library-capture-saved', onSaved)
    return () => window.removeEventListener('tlda-library-capture-saved', onSaved)
  }, [projectName, refresh])

  const filtered = query
    ? items.filter(item => item.title.toLowerCase().includes(query) || item.itemId.toLowerCase().includes(query)
      || String((item as any).transcription || '').toLowerCase().includes(query))
    : items

  const flash = (itemId: string, label = 'Copied!') => {
    const notice = { itemId, label }
    setFeedback(notice)
    window.setTimeout(() => setFeedback(current => current === notice ? null : current), 1400)
  }

  return (
    <div className="project-library-captures">
      <button
        type="button"
        className="project-document-row"
        onClick={() => {
          window.dispatchEvent(new CustomEvent('tlda-library-capture-region'))
        }}
        title="Drag a clipped region (document/PDF + ink) and save to Library (Alt+Shift+L)"
      >
        Capture region to Library
      </button>
      {filtered.map(item => (
        <div key={item.itemId} className="project-transcript-row" data-library-capture-row={item.itemId}>
          <button
            type="button"
            className="project-document-row"
            title={`${item.title} · v${item.version}${item.editable ? ' (editable native)' : ' (clipped backdrop)'}${(item as any).transcription ? ` — ${(item as any).transcription} (not checked)` : ''}`}
            onClick={() => {
              void copyLibraryReference(item.chatReference).then(copied => {
                flash(item.itemId, copied ? 'Copied!' : 'Copy unavailable')
              })
            }}
          >
            {feedback?.itemId === item.itemId ? feedback.label : `${item.title} (v${item.version})`}
          </button>
          <button
            type="button"
            className="project-transcript-action"
            title="Insert Markdown image reference at source editor cursor"
            onClick={() => {
              void insertLibraryReferenceIntoDocument(projectName, item.assetPath, item.title).then(() => flash(item.itemId))
            }}
          >
            Insert
          </button>
          {(item as any).transcription && (
            <button
              type="button"
              className="project-transcript-action"
              title="Insert the reading as an equation at source editor cursor (not checked)"
              onClick={() => {
                void insertLibraryEquationIntoDocument(projectName, String((item as any).transcription)).then(() => flash(item.itemId))
              }}
            >
              Equation
            </button>
          )}
          <button
            type="button"
            className="project-transcript-action"
            title="Place reference into open chat composer"
            onClick={() => {
              void insertLibraryReferenceIntoChat(item.chatReference).then(result => {
                flash(item.itemId, result === 'inserted' ? 'Inserted!' : result === 'copied' ? 'Copied!' : 'Copy unavailable')
              })
            }}
          >
            Chat
          </button>
          {item.editable && (
            <button
              type="button"
              className="project-transcript-action"
              title="Reopen editable native drawing on canvas (edits save as next version)"
              onClick={() => {
                window.dispatchEvent(new CustomEvent('tlda-library-capture-reopen', {
                  detail: { project: projectName, itemId: item.itemId, libraryFile: item.libraryFile },
                }))
              }}
            >
              Reopen
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

function ImageRecovery() {
  const editor = useEditor()
  const shapeIds = useValue('image-recovery-pages', () => editor.getCurrentPageShapes()
    .filter(shape => String(shape.type) === 'html-page').map(shape => shape.id), [editor])
  const [reports, setReports] = useState(() => new Map<string, DocHealthReport>(shapeIds.flatMap(id => {
      const report = htmlDocHealth.get(id)
      return report ? [[id, report] as const] : []
  })))
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const { type, shapeId, report } = event.data ?? {}
      if (type !== 'tlda-doc-health' || !shapeIds.includes(shapeId)) return
      if (event.source !== htmlIframeElements.get(shapeId)?.contentWindow) return
      setReports(previous => new Map(previous).set(shapeId, report))
    }
    window.addEventListener('message', receive)
    for (const id of shapeIds) {
      htmlIframeElements.get(id)?.contentWindow?.postMessage({ type: 'tlda-request-doc-health' }, '*')
    }
    return () => window.removeEventListener('message', receive)
  }, [shapeIds])
  const failedIds = shapeIds.filter(id => Number(reports.get(id)?.images?.failed) > 0)
  if (!failedIds.length) return null
  return (
    <button
      type="button"
      className="project-document-row"
      onClick={() => {
        for (const id of failedIds) {
          htmlIframeElements.get(id)?.contentWindow?.postMessage({ type: 'tlda-retry-images' }, '*')
        }
      }}
    >
      Retry failed images
    </button>
  )
}

// The live-canvas minimap rendered only the current tldraw page, and a book's
// chapters have lived on one page each since 797d571cf — so the "project map"
// was one chapter's rectangle in a grey box. A labelled button until a
// multi-page minimap exists.
function ProjectMapButton({
  returning,
  onNavigate,
}: {
  returning: boolean
  onNavigate: () => void
}) {
  return (
    <button
      type="button"
      className="project-map-navigate project-map-navigate-labelled"
      aria-label={returning ? 'Return to document view' : 'zoom out to project map'}
      title={returning ? 'Return to document view' : 'zoom out to project map'}
      onClick={onNavigate}
    >
      <svg width="14" height="14" viewBox="0 0 250 250" aria-hidden="true">
        <path
          d={returning ? 'M238 125 H12 M80 12 L12 125 L80 238' : 'M12 125 H238 M170 12 L238 125 L170 238'}
          fill="none"
          stroke="currentColor"
          strokeWidth="48"
          strokeLinecap="square"
          strokeLinejoin="miter"
        />
      </svg>
      <span>{returning ? 'Return to document view' : 'zoom out to project map'}</span>
    </button>
  )
}
