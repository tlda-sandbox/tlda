/**
 * Opening a column beside the paper fits the two on the screen: zoomed out just
 * enough that all the words of both show, with the same lines at the same
 * height. The blank outer margins can run off the edges; the inner ones, where
 * notes and line numbers face the column, are kept. It happens once, on
 * opening. After that the zoom is the reader's, and closing the column puts
 * back what they had, unless they have changed it.
 */
import type { Editor } from 'tldraw'
import { getReadabilityProfile } from '../readabilityProfile'

type AppWindow = Window & { __tldaCameraRestoredAt?: number; __tldaPhoneCameraSettlingUntil?: number; __tldaPhoneCameraReadyAt?: number }
type Span = { left: number; right: number }

/** What of a page's 800 units is margin on any paper, short of its words. */
export const OUTER_MARGIN = 90
/** Below this the paper's own type is too small to read, and the reader slides across as before. */
export const SMALLEST = 0.9
const MS = 200

/**
 * The camera that shows `span` whole with the view's middle line where it is, or
 * null to leave it alone. `taken` is how much of the left edge the tools cover.
 */
export function fittingCamera(camera: { x: number; y: number; z: number }, screen: { w: number; h: number }, { left, right }: Span, taken = 0) {
  const free = screen.w - taken
  const z = Math.min(camera.z, free / (right - left))
  if (z < SMALLEST && z < camera.z) return null
  const x = (taken + free / 2) / z - (left + right) / 2
  if (z === camera.z && -camera.x + taken / z <= left && -camera.x + screen.w / z >= right) return null
  return { x, y: camera.y + screen.h / 2 / z - screen.h / 2 / camera.z, z }
}

/** How far the drawing tools reach in from the left edge. */
function toolsWidth(editor: Editor) {
  const edge = editor.getContainer().getBoundingClientRect().left
  const rights = [...editor.getContainer().querySelectorAll('.tlui-main-toolbar--vertical .tlui-toolbar')].map(tools => tools.getBoundingClientRect()).filter(({ width }) => width).map(({ right }) => right - edge)
  return Math.max(0, ...rights)
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Once two frames in a row have left the camera where it was. A move that has
 * been asked for starts on the next frame, and until then, or between two slow
 * frames, the editor calls the camera idle. A page that draws no frames is not
 * waited for past two seconds.
 */
function atRest(editor: Editor) {
  return new Promise<void>(resolve => {
    let last = '', still = 0
    const finish = () => { editor.off('tick', look); clearTimeout(limit); resolve() }
    const look = () => {
      const { x, y, z } = editor.getCamera(), now = `${x},${y},${z}`
      still = now === last ? still + 1 : 0
      last = now
      if (still >= 2 && editor.getCameraState() !== 'moving') finish()
    }
    const limit = setTimeout(finish, 2000)
    editor.on('tick', look)
  })
}

/** Once the view is where it was left, or a link has taken it to its page: moving before that would stop it short. */
export async function viewSettled(editor: Editor) {
  const view = window as AppWindow
  for (let i = 0; i < 200 && !(view.__tldaCameraRestoredAt && (!view.__tldaPhoneCameraSettlingUntil || view.__tldaPhoneCameraReadyAt)); i++) await wait(50)
  await atRest(editor)
}

let before: { editor: Editor; camera: { x: number; z: number }; fitted: { x: number; z: number } } | null = null
let fitting: Promise<void> = Promise.resolve()

export function fitBeside(editor: Editor, span: () => Span | null) {
  fitting = (async () => {
    await viewSettled(editor)
    const wanted = span()
    if (!wanted) return
    const { x, y, z } = editor.getCamera(), next = fittingCamera({ x, y, z }, editor.getViewportScreenBounds(), wanted, toolsWidth(editor))
    if (!next) return
    before = { editor, camera: { x, z }, fitted: next }
    editor.setCamera(next, { animation: { duration: MS } })
    await wait(MS + 100)
  })()
  return fitting
}

/** Resolves when a fit under way is done, so what else brings the column into view starts from there. */
export const fitted = () => fitting

/** What of the Edits column has something in it, with a little either side: 584 of its 800 (EditsColumnHost.css). */
export const CARD_WIDTH = 608

type View = { x: number; z: number }
const atFit = (camera: View, fitted: View) =>
  Math.abs(camera.z - fitted.z) <= 1e-3 && Math.abs(camera.x - fitted.x) <= 2

// Going to an edit can recenter the view after fitting both columns. Compare
// the reader's next move with that landing, keeping the original departure.
export function rememberEditMove(editor: Editor, fitted: View) {
  const { x, z } = editor.getCamera()
  const camera = before?.editor === editor && atFit({ x, z }, before.fitted) ? before.camera : { x, z }
  before = { editor, camera, fitted }
}

/**
 * The camera with a point in the middle, zoomed out as far as `width` needs to
 * be all on the screen. Closing the column goes back to the zoom there was.
 */
export function cameraShowing(editor: Editor, { x, y }: { x: number; y: number }, width: number) {
  const camera = editor.getCamera(), { w, h } = editor.getViewportScreenBounds()
  const z = getReadabilityProfile().fitBeside ? Math.min(camera.z, w / width) : camera.z
  const next = { x: w / 2 / z - x, y: h / 2 / z - y, z }
  if (z < camera.z) rememberEditMove(editor, next)
  return next
}

/** The last column closed: back to the zoom there was, on the lines being read now. */
export function unfit(editor: Editor) {
  const was = before
  before = null
  if (!was || was.editor !== editor) return
  const { x, y, z } = editor.getCamera()
  if (!atFit({ x, z }, was.fitted)) return
  const { h } = editor.getViewportScreenBounds()
  editor.setCamera({ ...was.camera, y: y + h / 2 / was.camera.z - h / 2 / z }, { animation: { duration: MS } })
}
