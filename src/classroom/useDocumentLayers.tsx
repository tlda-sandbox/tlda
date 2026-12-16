import { useCallback, useEffect, useMemo, useState } from 'react'
import { react } from 'tldraw'
import type { Editor } from 'tldraw'
import { StudentAnnotationOverlay } from './StudentAnnotationOverlay'
import { studentOverlayRoomId } from './studentOverlayRoom'
import { StickyBar } from '../sticky/StickyBar'
import { ClassroomStickyInbox } from './ClassroomStickyInbox'
import { classroomApi, fetchRoomCapabilities, transferLayerShapes, type ClassroomIdentity } from './api'
import {
  applyLayerCapabilities,
  registerLayer,
  registeredLayers,
  unregisterLayer,
  readerLayers,
  memberLayers,
  setLayerVisible,
  setWriteTarget,
  type BookLayerState,
  type BookLayerId,
  type LayerCapability,
} from './bookLayers'
import { moveShapesToLayer, copyShapesToLayer, layerFrameConversion } from './moveBetweenLayers'
import { getEditorWMCore } from '../wm/editor-wm'
import { ensureClassroomLayer } from '../wm/classroom-layers'
import { withOverlayEditor, withoutOverlayEditor } from './overlayEditorRegistry'
import type { BookLayer } from './bookLayers'
import type { LayersValue } from './layersContext'
import { shouldResolveDocumentLayerIdentity } from './classroomSurface'
import { setMarkingLayerEditor } from './markingSelection'
import { CLASSROOM_SESSION_READY } from './privateTransport'

/**
 * A reader's layers over one document: the state, the overlay rooms that hold
 * them, and the two operations on a selection.
 *
 * This was inline in `BookViewer`, which is why the layers control could only
 * appear inside a book. Nothing in it is about books — it needs the document's
 * room, the editor drawing it, and who is reading. So it moved out whole, and
 * the two surfaces that render a document both call it.
 *
 * `resetKey` is what the overlays are keyed on. A book switching chapters must
 * tear its overlay rooms down and open the new document's; a standalone document
 * never changes underneath itself and passes nothing.
 */
export function useDocumentLayers({
  roomId,
  documentEditor,
  resetKey = '',
}: {
  roomId: string
  documentEditor: Editor | null
  resetKey?: string
}) {
  const [identity, setIdentity] = useState<ClassroomIdentity | null>(null)
  // Starts at the one layer every reader has. What else they have depends on
  // identity, and identity is asked for asynchronously, so this is the state
  // before the answer arrives rather than a guess at it.
  const [layers, setLayers] = useState<BookLayerState>(readerLayers)
  const [overlayEditors, setOverlayEditors] = useState<Map<BookLayerId, Editor>>(new Map())
  const [trackedSelectionCount, setTrackedSelectionCount] = useState(0)
  const [moveError, setMoveError] = useState('')

  // Identity follows the CREDENTIAL, not a query parameter: an instructor
  // authenticates with the RW bearer token and never carries a classroom one.
  // 401 is an ordinary reader, and the catch leaves them an ordinary document.
  useEffect(() => {
    if (!shouldResolveDocumentLayerIdentity(new URLSearchParams(window.location.search))) return
    let cancelled = false
    const refresh = () => {
      classroomApi.me()
        .then(next => { if (!cancelled) setIdentity(next) })
        .catch(() => { if (!cancelled) setIdentity(null) })
    }
    refresh()
    window.addEventListener(CLASSROOM_SESSION_READY, refresh)
    return () => { cancelled = true; window.removeEventListener(CLASSROOM_SESSION_READY, refresh) }
  }, [])

  // Which layers this reader has. Derived from what rooms they actually have,
  // not from their role in the abstract: anyone with an identity has the book's
  // layer and their own, and nobody has anybody else's. The set is derived; the
  // two selections over it are the reader's and are held — so the held
  // selections are dropped at the moment the base changes, during render rather
  // than in an effect, so no frame is drawn offering choices from the previous
  // reader's layers.
  const baseLayers = useMemo(() => identity ? memberLayers() : readerLayers(), [identity])

  // WHO IS READING CHANGING IS NOT WHAT IS OPEN CHANGING, and this used to
  // treat them as one event.
  //
  // The held selections are dropped when the base changes, so no frame offers
  // choices from the previous reader's layers. That was right while the set was
  // fixed per identity. Registered rows come and go as work is opened, so left
  // as it was, opening a second problem would drop the reader's visibility and
  // write target mid-session — a picker that resets itself whenever you use it.
  //
  // So the seed resets and the registered rows are re-applied on top: a new
  // reader loses the old reader's selections, and nobody loses what is open.
  const [layersBase, setLayersBase] = useState(baseLayers)
  if (layersBase !== baseLayers) {
    setLayersBase(baseLayers)
    setLayers(current => registeredLayers(current).reduce(registerLayer, baseLayers))
  }

  const mineLayer = layers.layers.find(l => l.id === 'mine')
  const commonVisible = layers.layers.find(l => l.id === 'common')?.visible ?? true

  // Which canvas holds which layer.
  const editorForLayer = useCallback((id: BookLayerId) => (
    id === 'common' ? documentEditor : overlayEditors.get(id) ?? null
  ), [documentEditor, overlayEditors])

  // Register and release are both identity-checked; `overlayEditorRegistry`
  // carries why, because the reason is an ordering neither call site shows.
  const rememberOverlayEditor = useCallback((id: BookLayerId, editor: Editor) => {
    setOverlayEditors(current => withOverlayEditor(current, id, editor) as Map<BookLayerId, Editor>)
    // The marker's stickies live on Mine; the pick list asks this layer which exist.
    if (id === 'mine') setMarkingLayerEditor(editor)
  }, [])

  const releaseOverlayEditor = useCallback((id: BookLayerId, editor: Editor) => {
    setOverlayEditors(current => withoutOverlayEditor(current, id, editor) as Map<BookLayerId, Editor>)
    if (id === 'mine') setMarkingLayerEditor(null)
  }, [])

  // Only the write target takes pointer input, so it is the only layer a
  // selection can be on — which makes "move the selection" unambiguous about
  // where it is moving FROM, with no rule needed to say so.
  const targetEditor = editorForLayer(layers.target)

  useEffect(() => {
    if (!targetEditor) return
    return react('selection on the write target', () => {
      setTrackedSelectionCount(targetEditor.getSelectedShapeIds().length)
      setMoveError('')
    })
  }, [targetEditor])

  const selectionCount = targetEditor ? trackedSelectionCount : 0

  /**
   * The conversion from the write target's frame into `destination`'s.
   *
   * Both layers are declared here rather than looked up, so the conversion is
   * asked of the model in every case — including the one where the answer is
   * the identity, which is what it is for classroom layers today. Special-casing
   * that would put the assumption back.
   */
  const frameConversionTo = useCallback((destination: BookLayerId) => {
    if (!documentEditor) return null
    const wm = getEditorWMCore(documentEditor)
    return layerFrameConversion(
      wm,
      ensureClassroomLayer(wm, layers.target),
      ensureClassroomLayer(wm, destination),
    )
  }, [documentEditor, layers.target])

  // Whose Mine this reader has: everyone with an identity has one. Student and
  // instructor ids are both `<course>:<login>`, so one person is one room
  // whichever way they signed in.
  const mineOwnerId = identity?.role === 'student' ? identity.studentId
    : identity?.role === 'instructor' ? identity.instructorId
    : null

  // Which sync room holds a layer: the book's own for `common`, the reader's
  // overlay room for `mine`. A sticky's recording is filed in its layer's room.
  const roomForLayer = useCallback((id: BookLayerId): string | null => {
    if (id === 'common') return roomId
    return mineOwnerId ? studentOverlayRoomId(roomId, mineOwnerId) : null
  }, [roomId, mineOwnerId])

  // What the server grants this reader in each layer's room, asked whenever
  // the document or the reader changes. The seed rows assume every layer is
  // writable; this is where that stops being an assumption — a read layer
  // keeps its visibility toggle but cannot become the write target, a denied
  // layer leaves the list (and its overlay below never opens), and writing
  // falls back to the first layer that is still writable. BookLayerId names
  // only these two rooms (registered rows reuse the ids), so the two rooms
  // are the whole ask. A failed lookup leaves the rows as they stand: the
  // server still enforces every socket and transfer, so the cost is a
  // control offering what the server then refuses with its reason.
  const [capabilities, setCapabilities] = useState<Partial<Record<BookLayerId, LayerCapability>>>({})
  useEffect(() => {
    const asked: [BookLayerId, string][] = [['common', roomId]]
    const mineRoom = roomForLayer('mine')
    if (mineRoom) asked.push(['mine', mineRoom])
    let cancelled = false
    fetchRoomCapabilities(asked.map(([, room]) => room))
      .then(found => {
        if (cancelled) return
        const byLayer: Partial<Record<BookLayerId, LayerCapability>> = {}
        for (const [id, room] of asked) if (found[room]) byLayer[id] = found[room]
        setCapabilities(byLayer)
        setLayers(current => applyLayerCapabilities(current, byLayer))
      })
      .catch(() => { /* capabilities unknown; the seed stands and the server enforces */ })
    return () => { cancelled = true }
  }, [roomId, identity, roomForLayer])

  // Move and copy are performed by the server against the authoritative room
  // stores; this side names the rooms, the selection, and the relative frame,
  // and writes nothing locally. The change arrives through sync like any other
  // writer's — so a refused transfer needs no rescue here: the annotations are
  // still on the layer they were on, and the server's reason says why.
  const transferSelection = useCallback((destination: BookLayerId, op: 'move' | 'copy') => {
    const toDestinationFrame = frameConversionTo(destination)
    const fromRoom = roomForLayer(layers.target)
    const toRoom = roomForLayer(destination)
    if (!targetEditor || !toDestinationFrame || !fromRoom || !toRoom || destination === layers.target) return null
    const ids = targetEditor.getSelectedShapeIds()
    if (!ids.length) return null
    const args = {
      fromRoom,
      toRoom,
      ids,
      toDestinationFrame,
      toPageId: editorForLayer(destination)?.getCurrentPageId(),
    }
    return op === 'move' ? moveShapesToLayer(transferLayerShapes, args) : copyShapesToLayer(transferLayerShapes, args)
  }, [targetEditor, editorForLayer, frameConversionTo, roomForLayer, layers.target])

  const moveSelectionToLayer = useCallback((destination: BookLayerId) => {
    transferSelection(destination, 'move')
      ?.then(() => {
        setMoveError('')
        // The destination is now where the work is, so that is where he is writing.
        setLayers(current => setWriteTarget(current, destination))
      })
      .catch((error: Error) => setMoveError(error.message))
  }, [transferSelection])

  // Copy does not move the write target: the originals are still on it, so that
  // is still where he is working. A move follows the work to its destination.
  const copySelectionToLayer = useCallback((destination: BookLayerId) => {
    transferSelection(destination, 'copy')
      ?.then(() => setMoveError(''))
      .catch((error: Error) => setMoveError(error.message))
  }, [transferSelection])

  // Registering is how a layer gets into the list -- the list is what has been
  // registered, not a set anyone maintains. `register` also takes the write
  // target, because the thing you just opened is the thing you are working on;
  // that is what lets him page to a student and mark with no picker
  // interaction, and leaves the picker as the way back to a layer he left.
  const register = useCallback((layer: BookLayer) => {
    setLayers(current => setWriteTarget(registerLayer(current, layer), layer.id))
  }, [])

  const targetMine = useCallback(() => {
    setLayers(current => setWriteTarget(current, 'mine'))
  }, [])

  const unregister = useCallback((id: BookLayerId) => {
    setLayers(current => unregisterLayer(current, id))
  }, [])

  const layersValue = useMemo<LayersValue>(() => ({
    state: layers,
    setVisible: (id, visible) => setLayers(current => setLayerVisible(current, id, visible)),
    setTarget: id => { setMoveError(''); setLayers(current => setWriteTarget(current, id)) },
    selectionCount,
    moveSelection: moveSelectionToLayer,
    copySelection: copySelectionToLayer,
    moveError,
    register,
    unregister,
  }), [layers, selectionCount, moveSelectionToLayer, copySelectionToLayer, moveError, register, unregister])

  // The overlay room: the reader's own. A reader with no identity gets no
  // overlay and no control, and the document is unchanged.
  const mine = overlayEditors.get('mine')
  const overlays = (
    <>
      {mineOwnerId && capabilities.mine !== 'deny' && (
        <StudentAnnotationOverlay
          key={`${resetKey}:${mineOwnerId}`}
          bookRoomId={roomId}
          studentId={mineOwnerId}
          bookEditor={documentEditor}
          visible={mineLayer?.visible ?? false}
          isWriteTarget={layers.target === 'mine'}
          onEditorMount={editor => rememberOverlayEditor('mine', editor)}
          onEditorRelease={editor => releaseOverlayEditor('mine', editor)}
        />
      )}
      {identity && mineOwnerId && documentEditor && mine && capabilities.mine !== 'deny' && (
        <ClassroomStickyInbox key={roomForLayer('mine')} book={documentEditor} mine={mine}
          roomId={roomId} reader={identity} targetMine={targetMine} />
      )}
      {/* Any reader may write a sticky, in a layer they already have. */}
      <StickyBar
        key={`${resetKey}:sticky`}
        roomId={roomId}
        documentEditor={documentEditor}
        targetEditor={targetEditor}
        targetRoomId={roomForLayer(layers.target)}
        mineEditor={mine ?? null}
        mineRoomId={roomForLayer('mine')}
        targetMine={targetMine}
        readerRole={identity?.role ?? null}
      />
    </>
  )

  return {
    layersValue,
    /** The document's own annotations are the common layer, so hiding it hides them. */
    annotationsHidden: !commonVisible,
    overlays,
    identity,
  }
}
