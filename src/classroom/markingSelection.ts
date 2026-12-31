/**
 * Which student's marking is on screen, per exercise.
 *
 * An instructor can switch between students and get back what they marked for
 * each one. Picking a student who already has a wrapped sticky shows it as it
 * is, with the option to continue. So the ✎ list on a solution callout drives
 * what is visible: picking a student shows that student's wrapped sticky for
 * that exercise and hides the others; picking one with no sticky starts a new
 * one; picking the shown student again hides it. Nothing is deleted, nothing
 * is moved: a hidden sticky is still on the marker's layer, it is just not
 * drawn. Continuing is the sticky's own Reply.
 *
 * Only on the instructor's marking page (`enable`). Elsewhere — a student's
 * page with a returned sticky in their layer, a lecture — every sticky draws.
 */
import type { Editor, TLShape } from 'tldraw'

let enabled = false
const shown = new Map<string, { studentId: string; handIn: string | null }>()
const listeners = new Set<() => void>()
let version = 0
let markingLayer: Editor | null = null
let controlsHost: { problemId: string; element: HTMLElement } | null = null

/** The current panel receives the saved take's existing actions. */
export function setMarkingControlsHost(problemId: string, element: HTMLElement | null): void {
  controlsHost = element ? { problemId, element } : null
  notify()
}

export function markingControlsHost(problemId: string): HTMLElement | null {
  return controlsHost?.problemId === problemId ? controlsHost.element : null
}

function notify() {
  version += 1
  for (const listener of listeners) listener()
}

export function subscribeMarkingSelection(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** A snapshot for `useSyncExternalStore`: changes whenever the selection does. */
export function markingSelectionVersion(): number {
  return version
}

/** The instructor's marking page is open: stickies follow the picks. */
export function enableMarkingSelection(on: boolean): void {
  if (enabled === on) return
  enabled = on
  notify()
}

export function isMarkingSelectionEnabled(): boolean {
  return enabled
}

/** The layer the marker's stickies live on, when it is mounted. */
export function setMarkingLayerEditor(editor: Editor | null): void {
  markingLayer = editor
}

/**
 * `handIn` is the page of the hand-in being marked. A student who hands in
 * again is marked afresh: what was marked before stays with the work it is
 * about, and shows when that earlier hand-in is opened.
 */
export function showMarkingStudent(problemId: string, studentId: string | null, handIn: string | null = null): void {
  const now = shown.get(problemId)
  if ((now?.studentId ?? null) === studentId && (now?.handIn ?? null) === handIn) return
  if (studentId) shown.set(problemId, { studentId, handIn })
  else shown.delete(problemId)
  notify()
}

/** Whether a marking is the one on screen, going by the student and hand-in it was made for. */
export function isMarkingShown({ problemId, studentId, handIn }: { problemId: string; studentId: string; handIn?: string | null }): boolean {
  return shown.get(problemId)?.studentId === studentId && isOfHandIn(problemId, handIn)
}

/** Markings from before hand-ins were recorded on them belong to all of a student's. */
function isOfHandIn(problemId: string, handIn?: string | null): boolean {
  const now = shown.get(problemId)?.handIn
  return !now || !handIn || now === handIn
}

/** Whether a wrapped sticky marking this student's answer is on the layer. */
export function hasWrappedMarking(problemId: string, studentId: string): boolean {
  return !!wrappedMarking(problemId, studentId)
}

export function wrappedMarking(problemId: string, studentId: string): { editor: Editor; shape: TLShape } | null {
  if (!markingLayer || markingLayer.isDisposed) return null
  const shape = markingLayer.getCurrentPageShapes().find(shape => isWrappedMarkingOf(shape, problemId, studentId))
  return shape ? { editor: markingLayer, shape } : null
}

function isWrappedMarkingOf(shape: TLShape, problemId: string, studentId: string): boolean {
  // `av-sticky` is this app's own shape, outside tldraw's shape union.
  if ((shape as { type: string }).type !== 'av-sticky') return false
  // An instructor's reply uses the same Return endpoint but is not the
  // saved marking the grader reopens when choosing a student's answer.
  const marks = (shape.meta as { marks?: { problemId?: string; studentId?: string; handIn?: string | null; reply?: boolean } }).marks
  return !marks?.reply && marks?.problemId === problemId && marks?.studentId === studentId && isOfHandIn(problemId, marks.handIn)
}
