/**
 * Where Cmd-click on a rendered passage opens its source: the browser source
 * editor or the local editor (texsync, e.g. Zed), by the person's
 * `source-click-target` preference. Cmd-Shift-click picks the other one.
 */
import { openInEditor } from './texsync'
import { atom } from '@tldraw/state'

export type SourceJump = {
  file: string; line: number; column?: number; highlightId?: string; linked?: boolean
  /** Show the file's Outline: the whole of it, or one section. `reading` is where in the paper the reader is. */
  outline?: { section?: string; depth?: number; reading?: { file: string; line: number } | null }
}
export type PaperRow = { filename: string; sha256: string; xStart: number; xEnd: number; y: number }
export type PaperSuggestion = PaperRow & { color: string; gutter: boolean }
export type PendingPaperReview = {
  pages: ReadonlySet<string>
  place: (filename: string, sha256: string) => Promise<void>
}

export type OpenEditorDraftGuard = {
  file: string
  status: string
  conflicted: boolean
  dirty: boolean
  pendingBuild: boolean
}

type BrowserEditor = {
  shapeId?: string
  projectName: () => string | null
  onScreen: () => boolean
  jump: (target: SourceJump) => void
  draftState?: () => OpenEditorDraftGuard | null
  hasPendingSplitWrite?: () => boolean
  /** Go to a file's outline. The canvas's Back returns to the file, place and view left behind. */
  outline?: (target: SourceJump) => void
  /** The file, line and view the reader is at. */
  here?: () => SourceJump
  follow?: (id: string, location: string) => void
  paper?: () => PaperSuggestion[]
  pendingPaper?: () => PendingPaperReview | null
}

/** The editor the annotation viewer holds. */
export const VIEWER_SOURCE_EDITOR = 'shape:annotation-viewer-source'

const editors = atom<BrowserEditor[]>('mounted source editors', [])

export function paperSuggestionsFor(project: string, filename: string) {
  return editors.get().flatMap(e => e.paper && e.projectName() === project
    ? e.paper().filter(row => row.filename === filename) : [])
}

export function pendingPaperFor(project: string, filename: string) {
  return editors.get().flatMap(editor => {
    const pending = editor.projectName() === project ? editor.pendingPaper?.() : null
    return pending?.pages.has(filename) ? [pending] : []
  })
}

const launchers = new Map<string, (target: SourceJump) => void>()
let placed: { id: string; target: SourceJump } | undefined

// Placement can finish on either side of the editor's lazy mount. Keep the
// one-shot jump out of the persisted panel so reopening it never replays it.
export function jumpAfterPlacement(id: string, target: SourceJump) {
  const mounted = editors.get().find(e => e.shapeId === id)
  if (mounted) mounted.jump(target)
  else placed = { id, target }
}

/** A mounted browser source editor offers itself as a Cmd-click target. */
export function registerBrowserSourceEditor(entry: BrowserEditor) {
  editors.update(entries => [...entries, entry])
  if (placed && placed.id === entry.shapeId) {
    const { target } = placed
    placed = undefined
    entry.jump(target)
  }
  return () => { editors.update(entries => entries.filter(e => e !== entry)) }
}

/**
 * A mounted workspace canvas offers to place a new browser source editor on
 * the HUD when Cmd-click wants the browser editor and none is open yet.
 */
export function registerSourceEditorLauncher(projectName: string, launch: (target: SourceJump) => void) {
  launchers.set(projectName, launch)
  return () => {
    if (launchers.get(projectName) === launch) launchers.delete(projectName)
  }
}

export function launchBrowserSourceEditor(projectName: string, location: SourceJump): boolean {
  const launch = launchers.get(projectName)
  if (!launch) return false
  launch(location)
  return true
}

function browserEditorFor(projectName: string, requireOnScreen: boolean) {
  const candidates = editors.get().filter(e => e.projectName() === projectName)
  return candidates.find(e => e.onScreen()) || (requireOnScreen ? null : candidates[0] || null)
}

// A highlight can navigate an editor the reader already has in view.
// Only an explicit source command should start placing a new editor.
export function visibleSourceEditor(projectName: string) {
  return browserEditorFor(projectName, true)
}

/** The editor drawn for one panel, wherever that panel is. */
export function sourceEditorIn(shapeId: string) {
  return editors.get().find(e => e.shapeId === shapeId)
}

// A stroke is not a command to open an editor or turn on Review.
export function visibleReviewEditor(projectName: string) {
  return editors.get().find(e => e.follow && e.projectName() === projectName && e.onScreen())
}

function normalizeSourcePath(file: string) {
  return file.replace(/^\.\//, '').replace(/\\/g, '/').trim()
}

/**
 * Inspect whether any mounted browser source editor for `(projectName, file)`
 * currently holds an unsaved, syncing, build-queued, errored, or conflicted
 * draft so external passage writes (`Edits`) never race or silently discard it.
 */
export function openEditorDraftForFile(projectName: string, file: string): OpenEditorDraftGuard | null {
  const target = normalizeSourcePath(file)
  if (!projectName || !target) return null
  for (const entry of editors.get()) {
    if (entry.projectName() !== projectName || !entry.draftState) continue
    const state = entry.draftState()
    if (!state) continue
    if (normalizeSourcePath(state.file) !== target) continue
    if (state.conflicted || state.dirty || state.pendingBuild) return state
  }
  return null
}

/** A reload must never turn the source editor’s pagehide flush into an approval. */
export function hasUnsettledSourceEditor() {
  return editors.get().some(editor => {
    if (editor.hasPendingSplitWrite?.()) return true
    const draft = editor.draftState?.()
    return !!draft && (draft.dirty || draft.conflicted || draft.pendingBuild)
  })
}

export async function openSource(projectName: string, file: string, line: number, column?: number, alternate = false) {
  return openSourceAt(projectName, { file, line, column }, alternate)
}

export async function openSourceAt(projectName: string, location: SourceJump, alternate = false) {
  // Loaded at click time: the page's click handler stays free of the
  // preference store's start-up (its logger and server sync).
  const { getPref } = await import('./preferences')
  const pref = getPref('source-click-target')
  const wantsBrowser = pref === 'local' ? alternate : !alternate
  if (wantsBrowser) {
    const requireOnScreen = pref === 'browser-visible' && !alternate
    const target = browserEditorFor(projectName, requireOnScreen)
    if (target) {
      target.jump(location)
      return
    }
    // When 'browser' is chosen (or alternate-clicked from 'local') and no
    // browser editor is open yet, launch one for HUD placement instead of
    // silently falling back to a local texsync daemon the user may not run.
    if (!requireOnScreen) {
      const launch = launchers.get(projectName)
      if (launch) {
        launch(location)
        return
      }
    }
  }
  // Local editor requested, or 'browser-visible' with no visible browser editor.
  void openInEditor(projectName, location.file, location.line, location.column)
}
