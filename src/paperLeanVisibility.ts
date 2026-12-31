/**
 * Per-viewer local visibility and lane placement for the Paper ⇄ Lean column.
 *
 * Visibility is purely local (persisted per project in localStorage and applied
 * via local CSS in besidePaperRestack.ts) so hiding the column never mutates
 * shared tldraw shapes in a collaborative room.
 *
 * When Lean is tucked behind another tab in a stacked side-column lane, its
 * shapes and handle hide locally via `stackedHidden` without altering the
 * user's saved `localStorage` visibility preference, and clicking a Lean link
 * in the paper activates its tab back to the front.
 */
import type { Editor } from 'tldraw'
import type { SvgPage } from './loaders/types'

export interface PaperLeanReturnTarget {
  label: string
  camera: { x: number; y: number; z: number }
}

const STORAGE_PREFIX = 'tlda-paper-lean-visible:'
const memoryVisible = new Map<string, boolean>()
const stackedHidden = new Map<string, boolean>()
const laneXOverrides = new Map<string, number | null>()
const activators = new Map<string, () => void>()
const listeners = new Set<() => void>()
interface PaperLeanPlacement {
  minimumX: () => number
  moveBy: (dx: number, dy: number) => boolean
  /** The paper page a TeX target prints as its `page` (1-based within the target). */
  paperPage?: (target: string, page: number) => SvgPage | undefined
}
const editorColumn = new WeakMap<Editor, { project: string; sections: readonly SvgPage[]; placement?: PaperLeanPlacement }>()
const emptySections: readonly SvgPage[] = []
const projectEditor = new Map<string, Editor>()
const activeCounts = new Map<string, number>()
const returnTargets = new Map<string, PaperLeanReturnTarget>()

function emit() {
  for (const fn of listeners) fn()
}

export function isPaperLeanVisible(project: string): boolean {
  if (!project) return true
  if (memoryVisible.has(project)) return memoryVisible.get(project)!
  try {
    const raw = globalThis.localStorage?.getItem(`${STORAGE_PREFIX}${project}`)
    if (raw === 'false') {
      memoryVisible.set(project, false)
      return false
    }
  } catch { /* ignore storage errors */ }
  return true
}

export function isPaperLeanStackedHidden(project: string): boolean {
  if (!project) return false
  return stackedHidden.get(project) === true
}

/** True when the Lean column is both enabled by the user and currently on top in its lane. */
export function isPaperLeanShownOnCanvas(project: string): boolean {
  return isPaperLeanVisible(project) && !isPaperLeanStackedHidden(project)
}

export function setPaperLeanStackedHidden(project: string, hidden: boolean): void {
  if (!project) return
  const prev = stackedHidden.get(project) === true
  if (prev === hidden) return
  if (hidden) stackedHidden.set(project, true)
  else stackedHidden.delete(project)
  emit()
}

export function getPaperLeanLaneX(project: string): number | null {
  if (!project) return null
  return laneXOverrides.get(project) ?? null
}

export function setPaperLeanLaneX(project: string, x: number | null): void {
  if (!project) return
  const normalized = x !== null && Number.isFinite(x) ? x : null
  const prev = laneXOverrides.get(project) ?? null
  if (prev === normalized) return
  if (normalized === null) laneXOverrides.delete(project)
  else laneXOverrides.set(project, normalized)
  emit()
}

export function registerPaperLeanActivator(project: string, activate: () => void): () => void {
  if (!project) return () => {}
  activators.set(project, activate)
  return () => {
    if (activators.get(project) === activate) activators.delete(project)
  }
}

/** Bring a stacked-behind Lean tab to the front of its lane when a paper link jumps to Lean. */
export function activatePaperLeanForEditor(editor: Editor): boolean {
  const column = editorColumn.get(editor)
  if (!column) return false
  const { project } = column
  if (!isPaperLeanVisible(project) || !isPaperLeanStackedHidden(project)) return false
  const activate = activators.get(project)
  if (!activate) return false
  stackedHidden.delete(project)
  activate()
  emit()
  return true
}

export function setPaperLeanVisible(project: string, visible: boolean): void {
  if (!project) return
  const prev = isPaperLeanVisible(project)
  memoryVisible.set(project, visible)
  try {
    globalThis.localStorage?.setItem(`${STORAGE_PREFIX}${project}`, visible ? 'true' : 'false')
  } catch { /* ignore storage errors */ }
  if (!visible) {
    returnTargets.delete(project)
    stackedHidden.delete(project)
  }
  if (prev !== visible) emit()
}

export function togglePaperLeanVisible(project: string): boolean {
  if (isPaperLeanVisible(project) && isPaperLeanStackedHidden(project)) {
    const activate = activators.get(project)
    if (activate) {
      stackedHidden.delete(project)
      activate()
      emit()
      return true
    }
  }
  const next = !isPaperLeanVisible(project)
  setPaperLeanVisible(project, next)
  return next
}

export function subscribePaperLeanVisibility(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/** Record that `editor` currently displays a Paper ⇄ Lean column for `project`. */
export function registerPaperLeanEditor(editor: Editor, project: string, sections: readonly SvgPage[] = emptySections, placement?: PaperLeanPlacement): () => void {
  const column = { project, sections, placement }
  editorColumn.set(editor, column)
  projectEditor.set(project, editor)
  activeCounts.set(project, (activeCounts.get(project) ?? 0) + 1)
  emit()
  let active = true
  return () => {
    if (!active) return
    active = false
    if (editorColumn.get(editor) === column) editorColumn.delete(editor)
    if (projectEditor.get(project) === editor) projectEditor.delete(project)
    const next = (activeCounts.get(project) ?? 1) - 1
    if (next <= 0) {
      activeCounts.delete(project)
      returnTargets.delete(project)
      // Where its tab is stays: a rebuild takes the column off and puts it back
      // at once, and the side columns, which set that, see no change.
    } else {
      activeCounts.set(project, next)
    }
    emit()
  }
}

export function getPaperLeanSections(editor: Editor): readonly SvgPage[] {
  return editorColumn.get(editor)?.sections ?? emptySections
}

export function getVisiblePaperLeanSections(editor: Editor): readonly SvgPage[] {
  const column = editorColumn.get(editor)
  return column && isPaperLeanShownOnCanvas(column.project) ? column.sections : emptySections
}

export function getPaperLeanPlacement(editor: Editor): PaperLeanPlacement | undefined {
  return editorColumn.get(editor)?.placement
}

export function hasActivePaperLean(project: string): boolean {
  return (activeCounts.get(project) ?? 0) > 0
}

export function isPaperLeanHidden(editor: Editor): boolean {
  const column = editorColumn.get(editor)
  return !!column && !isPaperLeanShownOnCanvas(column.project)
}

export function getPaperLeanReturn(project: string): PaperLeanReturnTarget | null {
  return returnTargets.get(project) ?? null
}

export function setPaperLeanReturn(project: string, target: PaperLeanReturnTarget | null): void {
  if (!project) return
  if (target) returnTargets.set(project, target)
  else returnTargets.delete(project)
  emit()
}

export function returnPaperLeanBack(project: string): boolean {
  const saved = returnTargets.get(project)
  const editor = projectEditor.get(project)
  if (!saved || !editor) return false
  returnTargets.delete(project)
  emit()
  editor.setCamera(saved.camera, { animation: { duration: 240 } })
  return true
}
