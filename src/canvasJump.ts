import { atom } from '@tldraw/state'
import type { Editor, TLPageId, TLShapeId } from 'tldraw'
import { sendCanvasPageShapesToBack } from './shapes/document-pages'
import { suppressFleetHudCameraTracking } from './wm/fleet-hud-state'

type Camera = { x: number; y: number; z: number }
// Puts back what a jump changed besides the view, and answers with the way to
// undo that in turn.
type Restore = () => Restore | undefined
type JumpOptions = { withSelection?: boolean; cameraOnly?: boolean; restore?: Restore }
type Visit = {
  pageId: TLPageId
  camera: Camera
  landing?: Camera
  spatialDocumentId?: string
  selectedShapeIds?: TLShapeId[]
  restore?: Restore
}
type History = { back: Visit[]; forward: Visit[]; landing?: Camera }
type World = Pick<typeof import('./spatialDocumentWorld'), 'currentSpatialDocument' | 'spatialNavigationDocuments' | 'activateSpatialDocument'>

// Unlike the document stack in the contents panel, same-paper jumps count.
// Only explicit navigation writes here. Scrolling changes the camera we
// snapshot on departure, never the original landing of the current visit.
function emptyHistory() {
  return atom<History>('canvas jumps', { back: [], forward: [] })
}
const histories = new WeakMap<Editor, { history: ReturnType<typeof emptyHistory>; world: World }>()

// The mounted reader supplies document navigation. A paper link on its
// own need not load the app's Fleet identity and browser configuration.
export function jumpHistory(editor: Editor, world: World) {
  let reader = histories.get(editor)
  if (!reader) {
    reader = { history: emptyHistory(), world }
    histories.set(editor, reader)
  }
  return reader.history
}

function snapshot(
  editor: Editor,
  { currentSpatialDocument, spatialNavigationDocuments }: World,
  landing: Camera | undefined,
  { withSelection, cameraOnly, restore }: JumpOptions,
): Visit {
  const { x, y, z } = editor.getCamera()
  return {
    pageId: editor.getCurrentPageId(), camera: { x, y, z }, landing,
    ...(cameraOnly ? {} : { spatialDocumentId: currentSpatialDocument(editor, spatialNavigationDocuments(editor))?.id }),
    ...(withSelection ? { selectedShapeIds: editor.getSelectedShapeIds() } : {}),
    ...(restore ? { restore } : {}),
  }
}

// Take the departure before changing pages. Record the destination supplied
// to tldraw, so a scroll during an animation cannot change Recenter. A late
// anchor measurement refines that same jump until the next navigation.
export function beginJump(editor: Editor, options: JumpOptions = {}) {
  // Only a mounted reader owns history. Other editor surfaces can also
  // use these navigation helpers and have no controls to consume a stack.
  const reader = histories.get(editor)
  if (!reader) return {
    arrive: () => false,
    centerOnPoint: (point: { x: number; y: number }, options?: Parameters<Editor['centerOnPoint']>[1]) => editor.centerOnPoint(point, options),
    setCamera: (camera: Camera, options?: Parameters<Editor['setCamera']>[1]) => editor.setCamera(camera, options),
  }
  const { history, world } = reader
  const before = history.get()
  const from = snapshot(editor, world, before.landing, options)
  let current = before
  const arrive = ({ x, y, z }: Camera = editor.getCamera()) => {
    if (editor.isDisposed || history.get() !== current) return false
    if (!options.withSelection && !options.restore && current === before && from.pageId === editor.getCurrentPageId()
      && from.camera.x === x && from.camera.y === y && from.camera.z === z) return true
    current = { back: [...before.back, from], forward: [], landing: { x, y, z } }
    history.set(current)
    return true
  }
  return {
    arrive,
    setCamera(camera: Camera, options?: Parameters<Editor['setCamera']>[1]) {
      if (arrive(camera)) editor.setCamera(camera, options)
    },
    centerOnPoint(point: { x: number; y: number }, options?: Parameters<Editor['centerOnPoint']>[1]) {
      const { w, h } = editor.getViewportPageBounds()
      if (arrive({ x: w / 2 - point.x, y: h / 2 - point.y, z: editor.getCamera().z })) {
        editor.centerOnPoint(point, options)
      }
    },
  }
}

export function followJump(editor: Editor, direction: 'back' | 'forward' | 'center') {
  const reader = histories.get(editor)
  if (!reader) return
  const { history, world } = reader
  const state = history.get()
  const motion = { animation: { duration: 300 } }
  if (direction === 'center') {
    if (state.landing) editor.setCamera(state.landing, motion)
    return
  }
  const view = state[direction].at(-1)
  if (!view || !editor.getPage(view.pageId)) return
  const other = direction === 'back' ? 'forward' : 'back'
  // A pan can change the nearest document without ever moving the Fleet
  // panels. Keep that same scope on the inverse trip.
  const departing = snapshot(editor, world, state.landing, {
    withSelection: !!view.selectedShapeIds, cameraOnly: view.spatialDocumentId === undefined,
    restore: view.restore?.(),
  })
  history.set({
    ...state, landing: view.landing,
    [direction]: state[direction].slice(0, -1),
    [other]: [...state[other], departing],
  })

  sendCanvasPageShapesToBack(editor)
  suppressFleetHudCameraTracking()
  const docs = view.spatialDocumentId === undefined ? [] : world.spatialNavigationDocuments(editor)
  const source = docs.find(doc => doc.id === departing.spatialDocumentId)
  const target = docs.find(doc => doc.id === view.spatialDocumentId)
  if (editor.getCurrentPageId() !== view.pageId) editor.setCurrentPage(view.pageId)
  if (source && target && source.id !== target.id) world.activateSpatialDocument(editor, source, target, departing.camera)
  editor.setCamera(view.camera, motion)
  if (view.selectedShapeIds) editor.setSelectedShapes(view.selectedShapeIds.filter(id => editor.getShape(id)))
  window.setTimeout(() => { if (!editor.isDisposed) sendCanvasPageShapesToBack(editor) }, 350)
}
