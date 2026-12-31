/**
 * Shared optional column <-> browser source editor (`FleetSourceEditorShape`)
 * synchronization contract — Step 1 toward a unified column model spanning:
 *   1. `origin-document` (rendered paper / Quarto / Markdown at x = 0),
 *   2. `side-column`     (managed `useSideColumns` lanes: Edits, History, Lean),
 *   3. `project-root`    (`spatialWorldDocument` sibling document roots), and
 *   4. `outline`         (structural outline views).
 *
 * Design invariants (`#12597502`, `#12597709`, `#12597808`, `#12603933`):
 * - Standalone review is first-class: when `Follow ↳` (`source-editor-motion`)
 *   is `'off'` (or no matching editor is visible), ordinary column interactions
 *   never move, focus, or launch an editor, and editor cursor moves never drive
 *   column highlights.
 * - Explicit `Cmd-click` / `Ctrl-click` jumps to source even when `Follow ↳` is
 *   `'off'`, without clobbering unsaved drafts open on a different file.
 * - Direct event-driven bus: zero per-column timers/polling, and zero routing
 *   through canvas camera motion (`beginJump` / `cameraIsAppMade`).
 * - Seat-of-editing protection: passive/linked column -> editor navigation
 *   requires exact `(projectName, file)` on a visible, live-revision, unfocused,
 *   clean editor — scrolling via `linked: true` so focus, selection, dirty text,
 *   and `Cmd-Z` undo history stay 100% untouched.
 * - Causally ordered timestamps eliminate feedback loops: a column-initiated
 *   linked scroll records `lastColumnNavigationAt`, so a parked editor cursor
 *   cannot bounce the column's active item back until the user next moves the
 *   cursor or edits in CodeMirror.
 */

import type { SourceJump } from '../sourceEditorJump'
import type { PassageSlot } from './types'

export type ColumnSurfaceRole = 'origin-document' | 'side-column' | 'project-root' | 'outline'

export interface ColumnSourceAnchor {
  surface?: ColumnSurfaceRole
  projectName: string
  file: string
  line: number
  column?: number
  endLine?: number
  revision?: string | null
}

export interface ColumnEditorDraftState {
  dirty: boolean
  status: string
  conflicted: boolean
  pendingBuild: boolean
}

export interface ColumnSyncEditorEntry {
  editorId: string
  projectName: () => string | null
  currentFile: () => string | null
  onScreen: () => boolean
  hasFocus: () => boolean
  isHistorical: () => boolean
  draftGuard: () => ColumnEditorDraftState
  jump: (target: SourceJump) => void
}

export interface SettledEditorCursor {
  editorId: string
  projectName: string
  file: string
  line: number
  lineText: string
  revision: string | null
  historical: boolean
  dirty: boolean
  hasFocus: boolean
  updatedAt: number
}

export type ColumnToEditorSkipReason =
  | 'invalid-anchor'
  | 'follow-off'
  | 'no-visible-editor'
  | 'wrong-file'
  | 'historical-revision'
  | 'editor-focused'
  | 'editor-dirty'
  | 'dirty-other-file'

export type ColumnToEditorResult =
  | { navigated: true; mode: 'linked' | 'explicit-editor' | 'launched-editor' | 'open-source'; editorId?: string }
  | { navigated: false; reason: ColumnToEditorSkipReason }

const mountedEditors = new Map<string, ColumnSyncEditorEntry>()
const settledCursors = new Map<string, SettledEditorCursor>()
const lastColumnNavByFile = new Map<string, number>()
const listeners = new Set<() => void>()

let monotonicClock = 0
function nextTick(): number {
  const now = Date.now()
  monotonicClock = now > monotonicClock ? now : monotonicClock + 1
  return monotonicClock
}

export function nextColumnSyncTick(): number {
  return nextTick()
}

let snapshotVersion = 0
function emitChange() {
  snapshotVersion += 1
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Isolate individual subscriber errors so other columns stay synced.
    }
  }
}

export function getColumnEditorSyncVersion(): number {
  return snapshotVersion
}

// Lazy browser preference wiring so importing `columnEditorSync.ts` in Node unit
// tests never triggers `preferences.ts` / `fleet-data.mjs` startup side effects.
let followOverrideForTests: boolean | null = null
let cachedBrowserFollow = false
let browserFollowSubscribed = false
let browserFollowLoading: Promise<boolean> | null = null

function attachBrowserFollowPreference(): Promise<boolean> | null {
  if (followOverrideForTests !== null) return null
  if (browserFollowSubscribed) return null
  if (typeof window === 'undefined') return null
  if (!browserFollowLoading) {
    browserFollowLoading = import('../preferences')
      .then(mod => {
        const read = () => mod.getPref('source-editor-motion') === 'follow'
        cachedBrowserFollow = read()
        if (!browserFollowSubscribed) {
          browserFollowSubscribed = true
          mod.subscribePref(() => {
            const next = read()
            if (next !== cachedBrowserFollow) {
              cachedBrowserFollow = next
              emitChange()
            }
          })
        }
        emitChange()
        return cachedBrowserFollow
      })
      .catch(() => false)
  }
  return browserFollowLoading
}

export function isColumnEditorFollowEnabled(explicitOverride?: boolean): boolean {
  if (typeof explicitOverride === 'boolean') return explicitOverride
  if (followOverrideForTests !== null) return followOverrideForTests
  void attachBrowserFollowPreference()
  return cachedBrowserFollow
}

async function resolveFollowEnabledAsync(explicitOverride?: boolean): Promise<boolean> {
  if (typeof explicitOverride === 'boolean') return explicitOverride
  if (followOverrideForTests !== null) return followOverrideForTests
  const pending = attachBrowserFollowPreference()
  if (pending) return pending
  return cachedBrowserFollow
}

export function normalizeColumnSourceFile(file: string | null | undefined): string {
  return String(file || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
}

/**
 * Match two project-relative source paths. Exact normalized equality always wins.
 * An included TeX file opened in an editor by bare basename (`./intro.tex`) may
 * match a canonical subpath (`sections/intro.tex`) only when one side has no
 * directory prefix and no sibling mounted editor in the project holds a
 * conflicting file with the same basename.
 */
export function columnSourceFilesMatch(
  a: string | null | undefined,
  b: string | null | undefined,
  projectEditors?: Iterable<ColumnSyncEditorEntry>,
): boolean {
  const left = normalizeColumnSourceFile(a)
  const right = normalizeColumnSourceFile(b)
  if (!left || !right) return false
  if (left === right) return true
  const leftBare = !left.includes('/')
  const rightBare = !right.includes('/')
  if (leftBare === rightBare) return false
  const bare = leftBare ? left : right
  const full = leftBare ? right : left
  if (!full.toLowerCase().endsWith('/' + bare.toLowerCase())) return false
  if (projectEditors) {
    const distinctFullPaths = new Set<string>()
    for (const entry of projectEditors) {
      const candidate = normalizeColumnSourceFile(entry.currentFile())
      if (!candidate || !candidate.includes('/')) continue
      if (candidate.toLowerCase().endsWith('/' + bare.toLowerCase())) {
        distinctFullPaths.add(candidate.toLowerCase())
      }
    }
    if (distinctFullPaths.size > 1) return false
  }
  return true
}

function projectFileKey(projectName: string, file: string): string {
  return `${projectName}::${normalizeColumnSourceFile(file)}`
}

function lastColumnNavTimestamp(
  projectName: string,
  file: string,
  projectEditors?: Iterable<ColumnSyncEditorEntry>,
): number {
  const exact = lastColumnNavByFile.get(projectFileKey(projectName, file)) ?? 0
  let best = exact
  for (const [key, ts] of lastColumnNavByFile) {
    if (ts <= best || !key.startsWith(`${projectName}::`)) continue
    const recordedFile = key.slice(projectName.length + 2)
    if (columnSourceFilesMatch(recordedFile, file, projectEditors)) best = ts
  }
  return best
}

export function subscribeColumnEditorSync(listener: () => void): () => void {
  void attachBrowserFollowPreference()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function registerColumnSyncEditor(entry: ColumnSyncEditorEntry): () => void {
  mountedEditors.set(entry.editorId, entry)
  emitChange()
  return () => {
    const current = mountedEditors.get(entry.editorId)
    if (current === entry) mountedEditors.delete(entry.editorId)
    settledCursors.delete(entry.editorId)
    emitChange()
  }
}

export function notifyColumnSyncEditorStateChanged(): void {
  emitChange()
}

export function publishSettledEditorCursor(
  input: Omit<SettledEditorCursor, 'updatedAt'> & { updatedAt?: number; bumpTimestamp?: boolean },
): SettledEditorCursor | null {
  const projectName = String(input.projectName || '').trim()
  const file = normalizeColumnSourceFile(input.file)
  const line = Math.floor(Number(input.line))
  if (!input.editorId || !projectName || !file || !Number.isFinite(line) || line < 1) return null
  const prev = settledCursors.get(input.editorId)
  const movedOrEdited = !prev
    || prev.projectName !== projectName
    || prev.file !== file
    || prev.line !== line
    || prev.lineText !== input.lineText
  const nextUpdatedAt = input.updatedAt !== undefined
    ? input.updatedAt
    : input.bumpTimestamp === true
      ? nextTick()
      : input.bumpTimestamp === false
        ? (prev ? prev.updatedAt : nextTick())
        : (movedOrEdited ? nextTick() : prev.updatedAt)
  const next: SettledEditorCursor = {
    editorId: input.editorId,
    projectName,
    file,
    line,
    lineText: String(input.lineText ?? ''),
    revision: input.revision ?? null,
    historical: Boolean(input.historical),
    dirty: Boolean(input.dirty),
    hasFocus: Boolean(input.hasFocus),
    updatedAt: nextUpdatedAt,
  }
  const unchanged = prev
    && prev.projectName === next.projectName
    && prev.file === next.file
    && prev.line === next.line
    && prev.lineText === next.lineText
    && prev.revision === next.revision
    && prev.historical === next.historical
    && prev.dirty === next.dirty
    && prev.hasFocus === next.hasFocus
    && prev.updatedAt === next.updatedAt
  if (unchanged) return prev
  settledCursors.set(input.editorId, next)
  emitChange()
  return next
}

export function clearSettledEditorCursor(editorId: string): void {
  if (settledCursors.delete(editorId)) emitChange()
}

function editorsForProject(projectName: string): ColumnSyncEditorEntry[] {
  const list: ColumnSyncEditorEntry[] = []
  for (const entry of mountedEditors.values()) {
    if (entry.projectName() === projectName) list.push(entry)
  }
  return list
}

function isEditorBusyWithDraft(state: ColumnEditorDraftState | null | undefined): boolean {
  if (!state) return false
  return Boolean(state.conflicted || state.dirty || state.pendingBuild)
}

/**
 * Inspect whether any mounted browser source editor for `(projectName, file)`
 * currently holds an unsaved, syncing, build-queued, errored, or conflicted
 * draft so external column passage writes (`Edits`) never clobber it.
 */
export function blockingEditorDraftForColumnFile(
  projectName: string,
  file: string,
): (ColumnEditorDraftState & { editorId: string; file: string }) | null {
  const wanted = normalizeColumnSourceFile(file)
  if (!projectName || !wanted) return null
  const projectList = editorsForProject(projectName)
  for (const entry of projectList) {
    const editorFile = normalizeColumnSourceFile(entry.currentFile())
    if (!columnSourceFilesMatch(editorFile, wanted, projectList)) continue
    const guard = entry.draftGuard()
    if (isEditorBusyWithDraft(guard)) {
      return { ...guard, editorId: entry.editorId, file: editorFile || wanted }
    }
  }
  return null
}

export function blockingEditorDraftMessage(projectName: string, file: string): string | null {
  const guard = blockingEditorDraftForColumnFile(projectName, file)
  if (!guard) return null
  const name = normalizeColumnSourceFile(file) || guard.file || 'this file'
  if (guard.conflicted) {
    return `Resolve the conflict in your open ${name} editor first — nothing was overwritten.`
  }
  if (guard.status === 'syncing') {
    return `Your open ${name} editor is still saving — wait for it to finish, then click again. Nothing was overwritten.`
  }
  if (guard.pendingBuild && !guard.dirty) {
    return `Your open ${name} editor has an unbuilt edit — wait for its build to succeed or revert it first. Nothing was overwritten.`
  }
  return `Save or resolve your unsaved draft in ${name} first — nothing was overwritten.`
}

/**
 * Navigate from a column (`Outline`, `Edits`, or future unified columns) to a
 * mounted browser source editor without routing through canvas camera motion.
 */
export async function navigateEditorFromColumn(
  anchor: ColumnSourceAnchor,
  options: {
    explicit?: boolean
    alternate?: boolean
    followEnabled?: boolean
    openSourceFallback?: (projectName: string, location: SourceJump, alternate: boolean) => Promise<void> | void
    launchEditorFallback?: (projectName: string, location: SourceJump) => boolean
  } = {},
): Promise<ColumnToEditorResult> {
  const projectName = String(anchor?.projectName || '').trim()
  const targetFile = normalizeColumnSourceFile(anchor?.file)
  const targetLine = Math.floor(Number(anchor?.line))
  if (!projectName || !targetFile || !Number.isFinite(targetLine) || targetLine < 1) {
    return { navigated: false, reason: 'invalid-anchor' }
  }
  const explicit = Boolean(options.explicit)
  const projectList = editorsForProject(projectName)
  const visibleEditors = projectList.filter(entry => entry.onScreen())

  if (!explicit) {
    const followOn = await resolveFollowEnabledAsync(options.followEnabled)
    if (!followOn) return { navigated: false, reason: 'follow-off' }
    if (!visibleEditors.length) return { navigated: false, reason: 'no-visible-editor' }

    const fileMatched = visibleEditors.filter(entry =>
      columnSourceFilesMatch(entry.currentFile(), targetFile, projectList),
    )
    if (!fileMatched.length) return { navigated: false, reason: 'wrong-file' }

    const liveMatched = fileMatched.filter(entry => !entry.isHistorical())
    if (!liveMatched.length) return { navigated: false, reason: 'historical-revision' }

    // Never scroll or disturb CodeMirror while the author is actively focused/typing in it.
    if (liveMatched.some(entry => entry.hasFocus())) {
      return { navigated: false, reason: 'editor-focused' }
    }

    const cleanTarget = liveMatched.find(entry => !isEditorBusyWithDraft(entry.draftGuard()))
    if (!cleanTarget) return { navigated: false, reason: 'editor-dirty' }

    const editorFile = normalizeColumnSourceFile(cleanTarget.currentFile()) || targetFile
    const stamp = nextTick()
    lastColumnNavByFile.set(projectFileKey(projectName, targetFile), stamp)
    lastColumnNavByFile.set(projectFileKey(projectName, editorFile), stamp)
    emitChange()
    cleanTarget.jump({
      file: editorFile,
      line: targetLine,
      ...(anchor.column ? { column: anchor.column } : {}),
      linked: true,
    })
    return { navigated: true, mode: 'linked', editorId: cleanTarget.editorId }
  }

  // Explicit jump (`Cmd-click` / `Ctrl-click`): works even when `Follow ↳` is Off.
  const location: SourceJump = {
    file: targetFile,
    line: targetLine,
    ...(anchor.column ? { column: anchor.column } : {}),
  }

  if (!options.alternate && visibleEditors.length > 0) {
    // 1. Prefer a visible live-revision editor already open on `targetFile`.
    // Jumping within the SAME file preserves unsaved Y.Text draft and Cmd-Z undo.
    const sameFileLive = visibleEditors.find(
      entry => !entry.isHistorical() && columnSourceFilesMatch(entry.currentFile(), targetFile, projectList),
    )
    if (sameFileLive) {
      const editorFile = normalizeColumnSourceFile(sameFileLive.currentFile()) || targetFile
      sameFileLive.jump({ ...location, file: editorFile })
      return { navigated: true, mode: 'explicit-editor', editorId: sameFileLive.editorId }
    }

    // 2. Otherwise switch a visible CLEAN live-revision editor open on another file.
    const cleanSwitchable = visibleEditors.find(
      entry => !entry.isHistorical() && !isEditorBusyWithDraft(entry.draftGuard()),
    )
    if (cleanSwitchable) {
      cleanSwitchable.jump(location)
      return { navigated: true, mode: 'explicit-editor', editorId: cleanSwitchable.editorId }
    }

    // 3. All visible editors hold dirty/conflicted text on another file or a pinned
    // historical revision — never clobber their buffers! Launch a sibling panel if possible.
    const launchFn = options.launchEditorFallback ?? (await import('../sourceEditorJump')).launchBrowserSourceEditor
    if (launchFn(projectName, location)) {
      return { navigated: true, mode: 'launched-editor' }
    }
    return { navigated: false, reason: 'dirty-other-file' }
  }

  const openFallback = options.openSourceFallback ?? (await import('../sourceEditorJump')).openSourceAt
  await openFallback(projectName, location, Boolean(options.alternate))
  return { navigated: true, mode: 'open-source' }
}

/**
 * Return the active settled editor cursor for `(projectName, file)` when
 * `Follow ↳` is enabled and a visible, live-revision editor holds that file.
 * Returns `null` when `Follow ↳` is off, when no matching editor is visible,
 * or when a more recent column-initiated linked scroll superseded a parked cursor.
 */
export function settledCursorForColumnFile(
  projectName: string | null | undefined,
  file: string | null | undefined,
  options: { followEnabled?: boolean } = {},
): SettledEditorCursor | null {
  if (!isColumnEditorFollowEnabled(options.followEnabled)) return null
  const project = String(projectName || '').trim()
  const wanted = normalizeColumnSourceFile(file)
  if (!project || !wanted) return null

  const projectList = editorsForProject(project)
  const navCutoff = lastColumnNavTimestamp(project, wanted, projectList)
  const candidates: SettledEditorCursor[] = []

  for (const entry of projectList) {
    if (!entry.onScreen() || entry.isHistorical()) continue
    const cursor = settledCursors.get(entry.editorId)
    if (!cursor || cursor.historical || cursor.projectName !== project) continue
    if (!columnSourceFilesMatch(cursor.file, wanted, projectList)) continue
    if (cursor.updatedAt <= navCutoff) continue
    candidates.push(cursor)
  }

  if (!candidates.length) return null
  candidates.sort((a, b) => {
    if (a.hasFocus !== b.hasFocus) return a.hasFocus ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  return candidates[0]
}

/**
 * Map a settled editor cursor to a 1-based file line matching `snapshotSource`
 * (which starts at 1-based file line `sourceStartLine`, e.g. after a `.tex`
 * preamble or section `Scope`). When the editor holds unsaved dirty lines above
 * the cursor, matches the cursor's non-trivial line text in `snapshotSource`
 * closest to `cursor.line`, falling back cleanly to the in-range cursor line.
 */
export function resolveOutlineSourceLineForCursor(
  snapshotSource: string,
  cursor: Pick<SettledEditorCursor, 'line' | 'lineText' | 'dirty'> | null | undefined,
  sourceStartLine = 1,
): number | null {
  if (!cursor || !Number.isFinite(cursor.line) || cursor.line < 1) return null
  const baseLineOffset = Number.isFinite(sourceStartLine) && sourceStartLine >= 1
    ? Math.floor(sourceStartLine) - 1
    : 0
  const sourceLines = String(snapshotSource || '').split(/\r?\n/)
  const total = Math.max(1, sourceLines.length)
  const minFileLine = 1 + baseLineOffset
  const maxFileLine = total + baseLineOffset
  const targetLine = Math.floor(cursor.line)
  if (!cursor.dirty) {
    if (targetLine < minFileLine || targetLine > maxFileLine) return null
    return targetLine
  }

  const trimmed = String(cursor.lineText || '').trim()
  if (trimmed.length >= 8) {
    const relIdx = targetLine - 1 - baseLineOffset
    if (relIdx >= 0 && relIdx < sourceLines.length && (sourceLines[relIdx] || '').trim() === trimmed) {
      return targetLine
    }
    let bestLine: number | null = null
    let bestDist = Infinity
    for (let i = 0; i < sourceLines.length; i++) {
      const candidate = sourceLines[i].trim()
      if (!candidate) continue
      if (candidate === trimmed || (trimmed.length >= 16 && candidate.includes(trimmed))) {
        const fileLineNum = i + 1 + baseLineOffset
        const dist = Math.abs(fileLineNum - cursor.line)
        if (dist < bestDist) {
          bestDist = dist
          bestLine = fileLineNum
        }
      }
    }
    if (bestLine !== null) return bestLine
  }
  if (targetLine < minFileLine || targetLine > maxFileLine) return null
  return targetLine
}

function lineSpanCount(text: string | null | undefined): number {
  const raw = String(text || '').replace(/\r\n/g, '\n').replace(/\n$/, '')
  if (!raw) return 1
  return Math.max(1, raw.split('\n').length)
}

/**
 * Find the `PassageSlot` in `Edits` corresponding to a settled editor cursor.
 * Never matches a slot from a different file. Handles multi-line `anchor_source`
 * spans as well as dirty drafts where lines were inserted/deleted above the slot.
 */
export function findMatchingEditsSlotId(
  slots: readonly Pick<PassageSlot, 'slot_id' | 'file' | 'line' | 'anchor_source'>[] | null | undefined,
  cursor: Pick<SettledEditorCursor, 'file' | 'line' | 'lineText' | 'dirty'> | null | undefined,
  projectEditors?: Iterable<ColumnSyncEditorEntry>,
): string | null {
  if (!slots?.length || !cursor || !Number.isFinite(cursor.line) || cursor.line < 1) return null
  const matchingFileSlots = slots.filter(slot =>
    columnSourceFilesMatch(slot.file, cursor.file, projectEditors),
  )
  if (!matchingFileSlots.length) return null

  const trimmedLine = String(cursor.lineText || '').trim()
  if (cursor.dirty && trimmedLine.length >= 10) {
    let bestTextSlot: { id: string; dist: number; spanLen: number } | null = null
    for (const slot of matchingFileSlots) {
      const anchor = String(slot.anchor_source || '')
      if (!anchor) continue
      const anchorLines = anchor.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
      const matchedText = anchorLines.some(l => l === trimmedLine || (trimmedLine.length >= 16 && l.includes(trimmedLine)))
      if (!matchedText) continue
      const start = Math.max(1, Math.floor(Number(slot.line) || 1))
      const dist = Math.abs(cursor.line - start)
      const spanLen = lineSpanCount(anchor)
      if (
        !bestTextSlot
        || dist < bestTextSlot.dist
        || (dist === bestTextSlot.dist && spanLen < bestTextSlot.spanLen)
      ) {
        bestTextSlot = { id: slot.slot_id, dist, spanLen }
      }
    }
    if (bestTextSlot) return bestTextSlot.id
  }

  let bestExact: { id: string; spanLen: number; dist: number } | null = null
  for (const slot of matchingFileSlots) {
    const start = Math.max(1, Math.floor(Number(slot.line) || 1))
    const spanLen = lineSpanCount(slot.anchor_source)
    const end = start + spanLen - 1
    if (cursor.line < start || cursor.line > end) continue
    const dist = Math.abs(cursor.line - start)
    if (
      !bestExact
      || spanLen < bestExact.spanLen
      || (spanLen === bestExact.spanLen && dist < bestExact.dist)
    ) {
      bestExact = { id: slot.slot_id, spanLen, dist }
    }
  }
  return bestExact?.id ?? null
}

/** Resolve the passive editor-linked `slot_id` across all files present in `slots`. */
export function activeEditorLinkedEditsSlotId(
  projectName: string | null | undefined,
  slots: readonly Pick<PassageSlot, 'slot_id' | 'file' | 'line' | 'anchor_source'>[] | null | undefined,
  options: { followEnabled?: boolean } = {},
): string | null {
  if (!projectName || !slots?.length || !isColumnEditorFollowEnabled(options.followEnabled)) return null
  const projectList = editorsForProject(projectName)
  if (!projectList.length) return null

  const distinctFiles: string[] = []
  for (const slot of slots) {
    const normalized = normalizeColumnSourceFile(slot.file)
    if (normalized && !distinctFiles.includes(normalized)) distinctFiles.push(normalized)
  }

  let bestCursor: SettledEditorCursor | null = null
  for (const file of distinctFiles) {
    const cursor = settledCursorForColumnFile(projectName, file, options)
    if (!cursor) continue
    if (
      !bestCursor
      || (cursor.hasFocus !== bestCursor.hasFocus && cursor.hasFocus)
      || (cursor.hasFocus === bestCursor.hasFocus && cursor.updatedAt > bestCursor.updatedAt)
    ) {
      bestCursor = cursor
    }
  }
  return bestCursor ? findMatchingEditsSlotId(slots, bestCursor, projectList) : null
}

export function setColumnFollowModeForTests(enabled: boolean | null): void {
  followOverrideForTests = enabled
  emitChange()
}

export interface ExplicitPointerSample {
  pointerId: number
  button: number
  clientX: number
  clientY: number
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
}

export interface ExplicitClickSample {
  detail: number
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
}

/**
 * Isolated pointer + paired-click state machine for explicit `Cmd`/`Ctrl`-click
 * source jumps on interactive buttons and column rows (`#12616713`, `#12617496`):
 * - Uses separate instances for child `<button>` vs. parent row body so bubbling
 *   `pointerdown` never clobbers the child's saved press coordinates.
 * - Requires a matching `pointerId` press within `< 6px` travel and a collapsed
 *   text selection before firing an explicit jump on `pointerup` (supporting WebKit
 *   iPad where `Meta+mouseup` on `<button>` suppresses `click`).
 * - Consumes the paired mouse `click` (`detail > 0`) after both accepted explicit
 *   jumps AND rejected modifier drags/selections so `onClick` never double-fires
 *   or turns a 14px `Cmd`-drag into a jump, while resetting on every fresh
 *   `pointerdown` and leaving keyboard activation (`detail === 0`) untouched.
 */
export function createColumnExplicitClickGate(dragThresholdPx = 6) {
  let down: { id: number; x: number; y: number } | null = null
  let suppressPairedMouseClick = false

  return {
    onPointerDown(sample: Pick<ExplicitPointerSample, 'pointerId' | 'button' | 'clientX' | 'clientY'>) {
      suppressPairedMouseClick = false
      if (sample.button !== 0) {
        down = null
        return
      }
      down = { id: sample.pointerId, x: sample.clientX, y: sample.clientY }
    },

    onPointerUp(
      sample: ExplicitPointerSample,
      hasNonCollapsedSelection: boolean,
    ): { action: 'explicit-jump'; shiftKey: boolean } | { action: 'none' } {
      const start = down
      down = null
      const mod = Boolean(sample.metaKey || sample.ctrlKey)
      if (sample.button !== 0) return { action: 'none' }
      const matched = Boolean(start && start.id === sample.pointerId)
      const dragged = !matched || Math.hypot(sample.clientX - start!.x, sample.clientY - start!.y) >= dragThresholdPx
      if (!mod) {
        if (dragged || hasNonCollapsedSelection) {
          suppressPairedMouseClick = true
        }
        return { action: 'none' }
      }
      // Modifier release: always consume any paired mouse `click` (`detail > 0`),
      // and jump ONLY when a matched press stayed within threshold with collapsed selection.
      suppressPairedMouseClick = true
      if (dragged || hasNonCollapsedSelection) {
        return { action: 'none' }
      }
      return { action: 'explicit-jump', shiftKey: Boolean(sample.shiftKey) }
    },

    onClick(
      sample: ExplicitClickSample,
      hasNonCollapsedSelection: boolean,
    ): { action: 'suppressed' | 'explicit-jump' | 'plain-activate'; shiftKey: boolean } {
      if (suppressPairedMouseClick && sample.detail > 0) {
        suppressPairedMouseClick = false
        return { action: 'suppressed', shiftKey: Boolean(sample.shiftKey) }
      }
      suppressPairedMouseClick = false
      if (sample.metaKey || sample.ctrlKey) {
        if (hasNonCollapsedSelection) {
          return { action: 'suppressed', shiftKey: Boolean(sample.shiftKey) }
        }
        return { action: 'explicit-jump', shiftKey: Boolean(sample.shiftKey) }
      }
      if (hasNonCollapsedSelection && sample.detail > 0) {
        return { action: 'suppressed', shiftKey: false }
      }
      return { action: 'plain-activate', shiftKey: false }
    },
  }
}

export function resetColumnEditorSyncForTests(): void {
  mountedEditors.clear()
  settledCursors.clear()
  lastColumnNavByFile.clear()
  followOverrideForTests = null
  monotonicClock = 0
  emitChange()
}
