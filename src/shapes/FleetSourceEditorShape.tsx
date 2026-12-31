/**
 * FleetSourceEditorShape — the editor inside the HUD fleet source-editor shape.
 * Its shape util is FleetSourceEditorShapeUtil, which loads this module (and
 * CodeMirror with it) the first time a source editor renders.
 *
 * Edits bind to the server-side source room. The room is the browser
 * participant and pushes checkpoints through the normal project authority path.
 */
import { firstDeclaredRootPath } from '../projectRoots'
import { currentDocumentInfo } from '../svgDocumentLoader'
import { onBackendRecovered } from '../tailscale/connectionRecovery'
import { recoverySnapshotStore } from '../tailscale/sessionSnapshot'
import {
  atom,
  getDisplayValues,
  stopEventPropagation,
  useEditor,
  type Editor,
  type HighlightShapeUtil,
  type TLViewportId,
} from 'tldraw'
import { normalizeSourceManifest, referencedRootsFromPaths } from '../../shared/source-manifest.mjs'
import { resolveBrowserEditorActor } from '../../shared/browser-editor-actor.mjs'
import { computeRelativeAssetPath } from '../../shared/library-capture.mjs'
import { getHumanId } from '../fleet/fleet-data.mjs'
import { selectionOutlineSpan, outlineSpanLines, type OutlineSelectionSpan } from './source-editor-extract-outline'
import { extractToOutline } from '../highlighterSnap'
import { remoteEditsStayOutOfHistory, undoPreservingRedoSelection as undo, vimEscapeBeforeCompletion, vimUndoRedo } from './source-editor-history'
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { ChangeSet, Compartment, EditorState, Prec, RangeSetBuilder, StateEffect, StateField, Text, type Extension, type RangeValue } from '@codemirror/state'
import { Decoration, EditorView, GutterMarker, gutterLineClass, keymap, lineNumbers, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, redo } from '@codemirror/commands'
import { getOriginalDoc, unifiedMergeView, updateOriginalDoc } from '@codemirror/merge'
import { conflictNotice, heldConflictRegions, markerConflictRegions, type ConflictMode, type ConflictRegion, type ServerConflictRow } from './source-conflict-regions'
import * as Y from 'yjs'
// @ts-expect-error — sync-core exports this at runtime but omits its internal API from declarations.
import { ReconnectManager } from '@tldraw/sync-core'
import { yCollab } from 'y-codemirror.next'
import { vim, getCM, Vim, CodeMirror as CM5 } from '@replit/codemirror-vim'
import { latex } from 'codemirror-lang-latex'
import { foldRChunks, quartoEditing } from './source-editor-quarto'
import { anchorLineForOutlineDepth, foldStillness, foldToDepth, unfoldOutlineToRaw, unfoldToFull } from './source-editor-fold'
import { foldPaper, texInputs, type PaperSection } from './source-editor-paper-outline'
import { cutWholeRows } from './source-editor-outline-cut'
import { outlineRowsChanged, paperOutlineRows, type OutlineInput } from './source-editor-outline-rows'
import { outlineSections, parseTexOutline, selectTexOutline } from '../../shared/tex-outline-parser.mjs'
import { parseMarkdownOutline } from '../../shared/md-outline-parser.mjs'
import { defaultOutlineDepth } from '../../shared/tex-outline-file.mjs'
import { quartoLockExtension, toggleHeadingLockInView } from './source-editor-lock'
import { DeckOutlinePreviewFace, type PreviewOutlineDepth } from './DeckOutlinePreviewFace'
import { outlineReading } from './source-editor-reading'
import { chooseTrackFocus, type TrackFocus } from './source-editor-tracks'
import { cursorLaserPoints } from './source-cursor-laser'
import { hasConflictMarkers, conflictMarkersAfterChanges } from './source-editor-conflict-markers'
import { useProjectPreambleMacros } from '../fleet/useProjectPreambleMacros'
import { getActiveMacros } from '../katexMacros'
import { FALLBACK_TIP_MACROS } from '../deckOutlineRichText'
import { parseDeckOutline } from '../../shared/deck-outline.mjs'
import { deckSlideHref } from '../deckOutlineSources'
import { codeFolding, HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'

// The languages only tag tokens; this is what colors them. Without it the
// editor showed every file as plain text.
const sourceHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, fontWeight: 'bold', color: '#6aa0e0' },
  { tag: [tags.emphasis], fontStyle: 'italic' },
  { tag: [tags.strong], fontWeight: 'bold' },
  { tag: [tags.link, tags.url], color: '#5fa8a0' },
  { tag: [tags.monospace, tags.string], color: '#c08a3e' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#8a8f98', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.tagName, tags.macroName], color: '#c0607a' },
  { tag: [tags.meta, tags.processingInstruction, tags.contentSeparator], color: '#9a7fd1' },
  { tag: [tags.bracket, tags.punctuation], color: '#8a8f98' },
])

// The LaTeX language (and its checker) only for LaTeX files. It was loaded for
// every file, so a.qmd was parsed as broken LaTeX and every line carried an
// orange squiggle. Quarto and Markdown files get the Markdown language;
// anything else stays plain text.
function sourceLanguageFor(file: string | null | undefined) {
  const name = String(file || '')
  if (/\.tex$/i.test(name)) return [latex(), codeFolding(), syntaxHighlighting(sourceHighlightStyle)]
  if (/\.(sty|cls|bib|ltx)$/i.test(name)) return [latex(), syntaxHighlighting(sourceHighlightStyle)]
  if (/\.(qmd|md|markdown|rmd)$/i.test(name)) return [quartoEditing(), syntaxHighlighting(sourceHighlightStyle)]
  return []
}

// Put the cursor on a source place and bring it into view.
function placeCursor(view: EditorView, target: SourceJump) {
  const line = view.state.doc.line(Math.max(1, Math.min(Math.floor(target.line), view.state.doc.lines)))
  const column = target.column && target.column > 0 ? Math.min(target.column - 1, line.length) : 0
  const mark = target.highlightId ? reviewPosition(view.state, target.highlightId) : undefined
  const anchor = mark ?? (line.from + (target.highlightId ? 0 : column))
  // Linked review / column follow scrolls without taking focus or moving the insertion point.
  view.dispatch({
    ...(target.linked ? {} : { selection: { anchor } }),
    effects: [
      reviewTarget.of(target.highlightId),
      ...(target.linked ? [setPointedBlock.of({ from: line.number, to: line.number })] : []),
      EditorView.scrollIntoView(anchor, { y: 'center' }),
    ],
  })
  if (!target.linked) view.focus()
}

// The rendered element under the reader's pointer, shown in the editor as the
// source block it came from: a band over those lines and their gutter. The
// canvas half of the source cursor laser, for pages that mark their blocks.
const setPointedBlock = StateEffect.define<{ from: number; to: number } | null>()
const pointedGutterMarker = new (class extends GutterMarker { elementClass = 'cm-source-pointed-gutter' })()
const pointedLine = Decoration.line({ class: 'cm-source-pointed' })
const pointedBlock = StateField.define<{ from: number; to: number } | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setPointedBlock)) value = effect.value
    if (value && tr.docChanged) value = null
    return value
  },
})
function pointedRanges<T extends RangeValue>(state: EditorState, value: T) {
  const block = state.field(pointedBlock, false)
  const builder = new RangeSetBuilder<T>()
  if (!block) return builder.finish()
  const last = Math.min(block.to, state.doc.lines)
  for (let n = Math.max(1, block.from); n <= last; n++) {
    const from = state.doc.line(n).from
    builder.add(from, from, value)
  }
  return builder.finish()
}
const sourcePointer = [
  pointedBlock,
  EditorView.decorations.compute([pointedBlock], state => pointedRanges(state, pointedLine) as DecorationSet),
  gutterLineClass.compute([pointedBlock], state => pointedRanges(state, pointedGutterMarker)),
]
// The lines of a held conflict's regions, marked with the pointed-block band and
// gutter bar. `initial` seeds a freshly built editor with the regions already
// known. The main update listener keeps an active notice's text current.
const setConflictLines = StateEffect.define<{ from: number; to: number }[]>()
function conflictRegionMarks(initial: () => { from: number; to: number }[]) {
  const field = StateField.define<{ from: number; to: number }[]>({
    create: initial,
    update(value, tr) {
      for (const effect of tr.effects) if (effect.is(setConflictLines)) value = effect.value
      return value
    },
  })
  const ranges = <T extends RangeValue>(state: EditorState, value: T) => {
    const builder = new RangeSetBuilder<T>()
    let last = 0
    for (const block of state.field(field)) {
      const end = Math.min(block.to, state.doc.lines)
      for (let n = Math.max(1, block.from, last + 1); n <= end; n++) {
        const from = state.doc.line(n).from
        builder.add(from, from, value)
        last = n
      }
    }
    return builder.finish()
  }
  return [
    field,
    EditorView.decorations.compute([field], state => ranges(state, pointedLine) as DecorationSet),
    gutterLineClass.compute([field], state => ranges(state, pointedGutterMarker)),
  ]
}
function showPointedBlock(view: EditorView | null, block: { from: number; to: number } | null) {
  if (!view) return
  const now = view.state.field(pointedBlock, false)
  if (now === block || (now && block && now.from === block.from && now.to === block.to)) return
  view.dispatch({ effects: setPointedBlock.of(block) })
}

const SLIDE_PEEK_SETTLE_MS = 260
const SLIDE_HEADING_LINE_RE = /^#{1,2}\s/

/**
 * A small icon at the end of each `#` and `##` heading shows that section or
 * slide in the annotation viewer, live, as chat's reference hovers do: rest on
 * the icon or click it. Passing over the rest of a line shows nothing. A
 * slide's title shows the step the cursor is at when the cursor is inside one
 * of that slide's fragments.
 */
function slidePeek(currentFile: () => string, currentProject: () => string | null) {
  const show = (view: EditorView, lineNumber: number, near: DOMRect) => {
    const line = view.state.doc.line(lineNumber)
    const found = slideForSourceLine(currentFile(), line.number)
    if (found) {
      const cursor = slideForSourceLine(currentFile(), view.state.doc.lineAt(view.state.selection.main.head).number)
      const sameSlide = cursor && cursor.box.shapeId === found.box.shapeId
        && cursor.box.indexh === found.box.indexh && cursor.box.indexv === found.box.indexv
      void showSlide(sameSlide && cursor.step !== null ? { ...found, step: cursor.step } : found, near, 'source-editor')
      return
    }
    const proj = currentProject()
    const file = currentFile()
    if (!proj) return
    const outline = parseDeckOutline({ source: view.state.doc.toString() })
    const entry = [
      ...outline.orphanSlides,
      ...outline.sections.flatMap(sec => sec.slides),
      ...outline.librarySlides,
      ...outline.sections,
      ...outline.library.filter(e => e.kind === 'section'),
    ].find(item => item.sourceLine === line.number)
    if (entry) void showAnySlidePreview(deckSlideHref(proj, file, entry.id), near, 'source-editor')
  }

  class PeekWidget extends WidgetType {
    override eq() { return true }
    override toDOM(view: EditorView) {
      const icon = document.createElement('span')
      icon.className = 'cm-slide-peek'
      icon.textContent = '👁'
      icon.title = 'Preview this slide'
      icon.setAttribute('aria-label', 'Preview this slide')
      let timer: number | null = null
      const open = (delayMs: number) => {
        if (timer !== null) window.clearTimeout(timer)
        timer = window.setTimeout(() => {
          timer = null
          if (!icon.isConnected) return
          show(view, view.state.doc.lineAt(view.posAtDOM(icon)).number, icon.getBoundingClientRect())
        }, delayMs)
      }
      icon.addEventListener('mouseenter', () => open(SLIDE_PEEK_SETTLE_MS))
      icon.addEventListener('mouseleave', event => {
        if (timer !== null) window.clearTimeout(timer)
        timer = null
        hideSlideUnlessIntoViewer(event)
      })
      // The icon is not text: pressing it must not move the cursor.
      icon.addEventListener('mousedown', event => event.preventDefault())
      icon.addEventListener('click', event => {
        event.preventDefault()
        event.stopPropagation()
        open(0)
      })
      return icon
    }
    override ignoreEvent() { return true }
  }
  const peek = Decoration.widget({ widget: new PeekWidget(), side: -1 })
  const decorate = (view: EditorView): DecorationSet => {
    if (!/\.qmd$/i.test(currentFile())) return Decoration.none
    const builder = new RangeSetBuilder<Decoration>()
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to;) {
        const line = view.state.doc.lineAt(pos)
        if (SLIDE_HEADING_LINE_RE.test(line.text)) builder.add(line.to, line.to, peek)
        pos = line.to + 1
      }
    }
    return builder.finish()
  }
  return [
    ViewPlugin.fromClass(class {
      decorations: DecorationSet
      constructor(view: EditorView) { this.decorations = decorate(view) }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.decorations = decorate(update.view)
      }
    }, { decorations: plugin => plugin.decorations }),
    EditorView.domEventHandlers({ keydown() { hideSlide(); return false } }),
    EditorView.theme({
      '.cm-slide-peek': {
        cursor: 'pointer',
        fontSize: '10px',
        marginLeft: '6px',
        opacity: '0',
        transition: 'opacity 120ms ease',
        userSelect: 'none',
      },
      '.cm-line:hover .cm-slide-peek': { opacity: '0.55' },
      '.cm-slide-peek:hover': { opacity: '1' },
    }),
  ]
}

// R chunks start folded in Quarto and R Markdown sources.
function foldChunksOnOpen(view: EditorView, file: string | null | undefined) {
  if (/\.(qmd|rmd)$/i.test(String(file || ''))) foldRChunks(view)
}
import { ProjectContext } from '../PanelContext'
import { STORE_HTTP } from '../activeConfig'
import { appendToken } from '../authToken'
import { clearChromeCondition, setChromeCondition } from '../chrome/conditions'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { htmlDocumentHasSourceFile, htmlMarkedElementNear, htmlRenderedElementForSourceLine, htmlSourceBlockAtCanvasPoint, htmlSourceBlockOfTarget, htmlSourceLineAnchorAtCanvasPoint, htmlSourceLineCanvasPosition, type HtmlSourceBlock, type HtmlSourceLineAnchor } from '../htmlSourceAnchors'
import { PDF_HEIGHT, PDF_WIDTH } from '../layoutConstants'
import { getPref, setPref, subscribePref } from '../preferences'
import { readabilityStyleVars } from '../readabilityProfile'
import { filesShareTexDocument, loadLookup, type LookupData } from '../synctexLookup'
import { withProjectPaths } from '../lookupLine'
import {
  SYNCTEX_MAX_Y,
  SYNCTEX_VIEWBOX_OFFSET,
  isUsableLookupEntry,
  lookupSourceLine,
  parseLookupLineKey,
  sourceLineToEditorCanvas,
} from '../synctexAnchor'
import { classifyCanvasPointerForSourceTrack, createSourceCameraTrackScheduler, editorWheelLineDelta, htmlShapeForSourceFile, shouldReuseTrackedSourceAnchor, shouldScrollEditorForAnchor } from '../sourceCursorTracking'
import { joinSourceRoom, restoreUndelivered, undeliveredEdits, withDelivered, type SourceRoomClient } from './source-room-client'
import { getVimMode, setVimMode, subscribeVimMode } from '../vimMode'
import { registerBrowserSourceEditor, type PendingPaperReview, type SourceJump } from '../sourceEditorJump'
import { reviewPosition, reviewTarget, reviewing, sourceReview, stepReview, trackReviewMarks, followReview,
  checkEditorProse, reviewFeedback, reviewMarks, dismissProse, proseResults, prosePaperRows, paperSuggestions } from './source-editor-review'
import { deckFragmentsKey, hideSlide, hideSlideUnlessIntoViewer, showAnySlidePreview, showSlide, slideForSourceLine } from '../sourceSlideHover'
import { cameraIsAppMade, cameraKeyOf } from '../appCameraMoves'
import { beginJump } from '../canvasJump'
import { recordPlaceDeparture } from '../placeStack'
import { ribbonForTyping } from '../ribbonInteraction'
import { typedApproval } from '../typedApproval'
import { clearVoiceAccumulator, notifyAccumulatorCursorMoved, setVoiceAccumulator } from '../voice.mjs'
import { getHudEditor, getMainEditor } from '../wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { frameFromHudPresence } from '../wm/fleet-interaction-frame'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { isTwoMarginLayoutShape } from './fleet-layout-plan'
import { createFleetShape, FLEET_TOOL_DIMS, isMyFleetShape, placeFleetShapeAtScreenPoint, selectFleetShapeForLayout } from './fleet-utils'
import {
  clearSettledEditorCursor,
  nextColumnSyncTick,
  notifyColumnSyncEditorStateChanged,
  publishSettledEditorCursor,
  registerColumnSyncEditor,
} from '../columns/columnEditorSync'
import './fleet-chat.css'

export type QmdEditorFace = 'raw' | 'outline' | 'preview'
export type OutlineFoldDepth = 1 | 2 | 3 | 4

function isPaperSource(file: string) {
  return /\.(?:tex|md|markdown)$/i.test(file)
}

/** Where the editor is: Back returns to one, and an outline link names one. */
interface EditorPlace {
  file: string
  line: number
  face: QmdEditorFace
  depth: OutlineFoldDepth
  scope: string
  section?: string
  reading?: { file: string; line: number } | null
  head?: number
  cursor?: Y.RelativePosition
  /** How far below the top of the text the cursor was, when it was in view. */
  fromTop?: number
  inserting?: boolean
}

function outlinePlace({ file, line, outline }: SourceJump): EditorPlace {
  const section = outline?.section || ''
  return {
    file: normalizeFile(file), line, face: 'outline', section, reading: outline?.reading,
    depth: Math.min(4, outline?.depth ?? (isPaperSource(file) ? defaultOutlineDepth(file, section) : DEFAULT_QMD_FACE_STATE.outlineDepth)) as OutlineFoldDepth,
    scope: isPaperSource(file) ? section : '',
  }
}

const paperDepths = [
  [1, '1', '1: Headings'],
  [2, '2', '2: Named blocks'],
  [3, '3', '3: Paragraphs'],
  [4, '4', '4: Sentences'],
] as const

interface PersistedQmdFaceState {
  face: QmdEditorFace
  outlineDepth: OutlineFoldDepth
  previewDepth: PreviewOutlineDepth
  previewNotes: boolean
  previewPictures: boolean
  prevEditFace: 'raw' | 'outline'
}

const DEFAULT_QMD_FACE_STATE: PersistedQmdFaceState = {
  face: 'raw',
  outlineDepth: 2,
  previewDepth: 2,
  previewNotes: false,
  previewPictures: false,
  prevEditFace: 'outline',
}

function qmdFaceStorageKey(projectName: string | undefined, file: string) {
  return `tlda:qmd-editor-face:${projectName || ''}:${normalizeFile(file)}`
}

function readPersistedQmdFaceState(projectName: string | undefined, file: string): PersistedQmdFaceState {
  if (isPaperSource(file)) return { ...DEFAULT_QMD_FACE_STATE, outlineDepth: defaultOutlineDepth(file) }
  if (typeof window === 'undefined') return DEFAULT_QMD_FACE_STATE
  try {
    const raw = window.localStorage.getItem(qmdFaceStorageKey(projectName, file))
    if (!raw) return DEFAULT_QMD_FACE_STATE
    const parsed = JSON.parse(raw) as Partial<PersistedQmdFaceState>
    const face: QmdEditorFace = parsed.face === 'outline' || parsed.face === 'preview' ? parsed.face : 'raw'
    const outlineDepth: OutlineFoldDepth = parsed.outlineDepth === 1 || parsed.outlineDepth === 3 || parsed.outlineDepth === 4 ? parsed.outlineDepth : 2
    const previewDepth: PreviewOutlineDepth =
      parsed.previewDepth === 1 || parsed.previewDepth === 3 || parsed.previewDepth === 4 ? parsed.previewDepth : 2
    const previewNotes = Boolean(parsed.previewNotes)
    const previewPictures = Boolean(parsed.previewPictures)
    const prevEditFace: 'raw' | 'outline' = parsed.prevEditFace === 'raw' ? 'raw' : 'outline'
    return { face, outlineDepth, previewDepth, previewNotes, previewPictures, prevEditFace }
  } catch {
    return DEFAULT_QMD_FACE_STATE
  }
}

import { DEFAULT_LASER_ALPHA, readLaserAlpha, writeLaserAlpha } from './source-editor-laser-alpha'
export { DEFAULT_LASER_ALPHA, readLaserAlpha, writeLaserAlpha }

function writePersistedQmdFaceState(projectName: string | undefined, file: string, state: PersistedQmdFaceState) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(qmdFaceStorageKey(projectName, file), JSON.stringify(state))
  } catch {
    // Ignore storage quota errors.
  }
}

// Seconds of no typing before the editor commits on its own. This is the
// third write boundary — see AGENTS.md "Project as world". Clamped so a
// bad preference can't turn the editor back into a keystroke stream or
// swallow a write for minutes.
const MIN_IDLE_WRITE_SEC = 1
const MAX_IDLE_WRITE_SEC = 60
function idleWriteMs(): number {
  const sec = Number(getPref('source-write-idle-sec'))
  if (!Number.isFinite(sec)) return 4000
  return Math.min(MAX_IDLE_WRITE_SEC, Math.max(MIN_IDLE_WRITE_SEC, sec)) * 1000
}
// An armed write with no timer: the save trigger is 'leave' or 'manual'.
const HELD_WRITE = -1
const SOURCE_CONTEXT_BEFORE = 28
const SOURCE_CONTEXT_AFTER = 44
const SOURCE_TRACK_LINE_THRESHOLD = 2
const SOURCE_SPLIT_LINE_WINDOW = 90
const STORE_API = STORE_HTTP.replace(/\/$/, '')


// The editor's settings view, shown in place of the editor from its button
// panel, as the DocView shows its sources.
const SETTINGS: Array<{ pref: 'source-editor-motion' | 'source-save-trigger' | 'source-click-target'; title: string; options: Array<{ value: string | boolean; label: string; hint: string }> }> = [
  { pref: 'source-editor-motion', title: 'Follow', options: [
    { value: 'follow', label: 'On', hint: 'The editor follows the document as you scroll it, and the document follows the editor. Never while you type, never on a rebuild.' },
    { value: 'off', label: 'Off', hint: 'Nothing moves on its own. When the editor and the document are apart, the editor names where the document is; click it to rejoin.' },
  ] },
  { pref: 'source-save-trigger', title: 'Send for a build', options: [
    { value: 'pause', label: 'After a typing pause', hint: 'Also when you leave the editor.' },
    { value: 'leave', label: 'When I leave the editor', hint: 'Clicking out, or leaving Vim insert mode. Cmd-S sends at any time.' },
    { value: 'manual', label: 'Only when I say', hint: 'Cmd-S, or click the status line.' },
  ] },
  { pref: 'source-click-target', title: 'Cmd-click on the document opens', options: [
    { value: 'browser-visible', label: 'This editor when it is on screen', hint: 'Otherwise the local editor. Cmd-Shift-click picks the other one.' },
    { value: 'browser', label: 'This editor', hint: 'Cmd-Shift-click opens the local editor.' },
    { value: 'local', label: 'The local editor', hint: 'Through texsync, e.g. Zed. Cmd-Shift-click opens this editor.' },
  ] },
]

// How long after the last key the editor's place is read for the rest of the app:
// a real pause, then the browser's idle time.
const AFTER_INPUT_MS = 500
const AFTER_INPUT_IDLE_TIMEOUT_MS = 500

const sourceEditorHistoryKeymap = Prec.highest(keymap.of([
  { key: 'Mod-z', run: undo, preventDefault: true },
  { key: 'Mod-y', mac: 'Mod-Shift-z', run: redo, preventDefault: true },
  { linux: 'Ctrl-Shift-z', run: redo, preventDefault: true },
]))

// True when Vim was in insert or visual mode and has now handled Escape.
function leaveVimModeWithEscape(view: EditorView): boolean {
  const cm = getCM(view)
  const vimState = cm?.state.vim
  if (!cm || !(vimState?.insertMode || vimState?.visualMode)) return false
  Vim.handleKey(cm, '<Esc>', 'user')
  return true
}

const sourceEditorTheme = EditorView.theme({
  '.cm-source-pointed': { backgroundColor: 'rgba(255, 64, 64, 0.10)' },
  '.cm-gutterElement.cm-source-pointed-gutter': { boxShadow: 'inset -3px 0 0 rgba(255, 64, 64, 0.85)', color: 'rgba(255, 120, 120, 0.95)' },
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
    color: 'var(--text-bright, #c0c0d4)',
  },
  '.cm-scroller': {
    fontFamily: '"SF Mono", Menlo, Monaco, "Courier New", monospace',
    fontSize: 'var(--fleet-font-body)',
    opacity: 'var(--fleet-content-alpha, 1)',
    lineHeight: '1.45',
  },
  '.cm-content': {
    padding: '2px 10px',
    caretColor: 'var(--text-bright, #c0c0d4)',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--text-dim, #8888a0)',
    borderRight: '0',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    paddingLeft: '0',
    paddingRight: '8px',
  },
  '.cm-activeLine': {
    backgroundColor: 'transparent',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
    color: 'var(--text-dim, #8888a0)',
    opacity: '0.65',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'rgba(122, 158, 200, 0.28) !important',
  },
  '.cm-panels': {
    backgroundColor: 'var(--surface, #161625)',
    color: 'var(--text, #a8a8c0)',
    borderColor: 'var(--glass-5, rgba(255,255,255,0.06))',
  },
  '.cm-panels input': {
    fontFamily: '"SF Mono", Menlo, Monaco, "Courier New", monospace',
    fontSize: '11px',
  },
})

function normalizeFile(file: string) {
  return file.replace(/^\.\//, '') || 'main.tex'
}

function basename(file: string) {
  return normalizeFile(file).replace(/^.*[\\/]/, '')
}

function projectApiPath(projectName: string, path: string) {
  return `${STORE_API}/api/projects/${encodeURIComponent(projectName)}${path}`
}

function browserEditedBy() {
  return resolveBrowserEditorActor({
    search: typeof window !== 'undefined' ? window.location.search : '',
    fallback: getHumanId(),
  })
}

function sourceSyncPath(projectName: string, sourceFile: string) {
  const base = new URL(STORE_API)
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
  base.pathname = `/source-sync/${encodeURIComponent(projectName)}/${encodeURIComponent(sourceFile)}`
  base.search = ''
  return appendToken(base.toString())
}

/** The paths in the project's accepted source. */
async function acceptedSourcePaths(projectName: string): Promise<string[]> {
  try {
    const res = await fetch(projectApiPath(projectName, '/source-files'))
    const { files } = res.ok ? await res.json() : { files: null }
    return Array.isArray(files) ? files.map(normalizeFile) : []
  } catch {
    return []
  }
}

async function loadProjectLookup(projectName: string): Promise<LookupData | null> {
  const [lookup, files] = await Promise.all([loadLookup(projectName), acceptedSourcePaths(projectName)])
  return lookup && withProjectPaths(lookup, files)
}

function uint8ToBase64(update: Uint8Array) {
  let binary = ''
  update.forEach(byte => { binary += String.fromCharCode(byte) })
  return btoa(binary)
}

function base64ToUint8(value: string) {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0))
}

function sourceRoomSnapshotCovers(snapshot: Y.Snapshot, prior: Y.Snapshot) {
  for (const [client, clock] of prior.sv) {
    if ((snapshot.sv.get(client) ?? 0) < clock) return false
  }
  return Y.equalDeleteSets(snapshot.ds, Y.mergeDeleteSets([snapshot.ds, prior.ds]))
}

function getFleetStyleVars(): CSSProperties {
  return readabilityStyleVars() as CSSProperties
}

function useFleetStyleVars() {
  const [vars, setVars] = useState(getFleetStyleVars)
  useEffect(() => subscribePref(() => setVars(getFleetStyleVars())), [])
  return vars
}

function sourceWindowForText(text: string, centerLine: number) {
  const lines = text.split('\n')
  const targetLine = Math.max(1, Math.min(Math.floor(centerLine || 1), Math.max(1, lines.length)))
  const startLine = Math.max(1, targetLine - SOURCE_CONTEXT_BEFORE)
  const endLine = Math.min(lines.length, targetLine + SOURCE_CONTEXT_AFTER)
  return {
    startLine,
    endLine,
    targetLine,
    text: lines.slice(startLine - 1, endLine).join('\n'),
  }
}

function lineStatusText(file: string, sourceWindow: { targetLine: number }) {
  void file
  return `L${sourceWindow.targetLine}`
}

type SourceSplit = {
  beforeFile: string
  beforeLine: number
  afterFile: string
  afterLine: number
}

type SourceAnchor = {
  file: string
  line: number
  page: number
  source: 'synctex' | 'html-page'
  anchored: true
}

type TrackedSourceAnchor = {
  shapeId?: string
  file: string
  line: number | null
  page: number
  source?: 'synctex' | 'html-page'
  anchored: boolean
}

type DocumentVersion = {
  remote: string
  branch: string
  commit: string
  selected: boolean
  writable: boolean
}

function documentVersionKey(version: DocumentVersion) {
  return `${version.remote}\0${version.branch}\0${version.commit}`
}

function documentVersionLabel(version: DocumentVersion) {
  return `${version.remote}/${version.branch} @${version.commit.slice(0, 7)}`
}

// Where the source cursor laser can point: synctex spans on a PDF the reader
// is anchored in, or the rendered element of a Quarto page or Reveal deck on
// the canvas that shows this file.
function sourceCursorLaserTarget(anchor: TrackedSourceAnchor | null | undefined, file: string): 'pdf' | 'html' | null {
  if (anchor?.source === 'synctex' && anchor.anchored && anchor.line != null) return 'pdf'
  return htmlPagesShowingFile(file).length ? 'html' : null
}

function sourceSplitForAnchor(lookup: LookupData | null, anchor: SourceAnchor): SourceSplit | null {
  if (!lookup || !anchor.page) return null
  const rows: Array<{ file: string; line: number; y: number }> = []
  for (const [key, entry] of Object.entries(lookup.lines || {})) {
    if (entry.page !== anchor.page) continue
    if (!isUsableLookupEntry(entry)) continue
    const parsed = parseLookupLineKey(key, lookup)
    if (!Number.isFinite(parsed.line)) continue
    rows.push({ ...parsed, y: entry.y })
  }
  rows.sort((a, b) => a.y - b.y)

  let best: { split: SourceSplit; score: number } | null = null
  for (let i = 1; i < rows.length; i += 1) {
    const prev = rows[i - 1]
    const next = rows[i]
    if (prev.file === next.file) continue
    const split = {
      beforeFile: prev.file,
      beforeLine: prev.line,
      afterFile: next.file,
      afterLine: next.line,
    }
    const score = anchor.file === prev.file
      ? Math.abs(anchor.line - prev.line)
      : anchor.file === next.file
        ? Math.abs(anchor.line - next.line)
        : SOURCE_SPLIT_LINE_WINDOW + 1
    if (!best || score < best.score) best = { split, score }
  }
  return best && best.score <= SOURCE_SPLIT_LINE_WINDOW ? best.split : null
}

const VIM_REGEX_HINT_RE = /\s*\((?:set (?:no)?pcre to use (?:Vim|vim) regexps?|(?:JavaScript|Vim) regexp: set (?:no)?pcre)\)/g

function stripVimRegexHints(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Node[] = []
  while (walker.nextNode()) textNodes.push(walker.currentNode)
  for (const node of textNodes) {
    const next = node.textContent?.replace(VIM_REGEX_HINT_RE, '') ?? ''
    if (next !== node.textContent) node.textContent = next
  }
}

// Pull this file's conflicted text out of a stale-base rejection. The server
// stores each file's three-way merge on the evidence record as base64; a status
// of 'conflict' means the merged text carries real git markers.
function conflictedTextFor(payload: any, sourcePath: string): string | null {
  const status = payload?.status ?? payload?.lifecycleStatus
  if (status !== 'stale-base') return null
  const classifications = payload?.evidence?.classifications
  if (!Array.isArray(classifications)) return null
  const match = classifications.find((c: any) => c?.path === sourcePath && c?.status === 'conflict' && c?.merged)
  if (!match) return null
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(match.merged), (c) => c.charCodeAt(0)))
  } catch {
    return null
  }
}

type ConflictSide = 'ours' | 'theirs'

function replaceConflictMarkers(text: string, side: ConflictSide) {
  return text.replace(
    /^<<<<<<<[^\n]*(?:\n|$)([\s\S]*?)^=======(?:\n|$)([\s\S]*?)^>>>>>>>[^\n]*(?:\n|$)/gm,
    (_match, ours, theirs) => side === 'ours' ? ours : theirs,
  )
}

function conflictMergeDocs(text: string, side: ConflictSide) {
  if (!hasConflictMarkers(text)) return null
  const otherSide = side === 'ours' ? 'theirs' : 'ours'
  return {
    currentText: replaceConflictMarkers(text, side),
    originalText: replaceConflictMarkers(text, otherSide),
  }
}

function boundsValue(bounds: any, key: 'x' | 'y' | 'w' | 'h') {
  if (!bounds) return 0
  if (key === 'x') return Number(bounds.x ?? bounds.minX ?? 0)
  if (key === 'y') return Number(bounds.y ?? bounds.minY ?? 0)
  if (key === 'w') return Number(bounds.w ?? bounds.width ?? 0)
  return Number(bounds.h ?? bounds.height ?? 0)
}

function viewportValue(viewport: any, key: 'minX' | 'minY' | 'maxX' | 'maxY' | 'width' | 'height') {
  if (!viewport) return 0
  if (key === 'minX') return Number(viewport.minX ?? viewport.x ?? 0)
  if (key === 'minY') return Number(viewport.minY ?? viewport.y ?? 0)
  if (key === 'maxX') return Number(viewport.maxX ?? ((viewport.x ?? viewport.minX ?? 0) + (viewport.w ?? viewport.width ?? 0)))
  if (key === 'maxY') return Number(viewport.maxY ?? ((viewport.y ?? viewport.minY ?? 0) + (viewport.h ?? viewport.height ?? 0)))
  if (key === 'width') return Number(viewport.width ?? viewport.w ?? ((viewport.maxX ?? 0) - (viewport.minX ?? 0)))
  return Number(viewport.height ?? viewport.h ?? ((viewport.maxY ?? 0) - (viewport.minY ?? 0)))
}

function sourceAnchorForViewport(mainEditor: any, lookup: LookupData | null): SourceAnchor | null {
  if (!mainEditor || !lookup) return null
  const viewport = mainEditor.getViewportPageBounds?.()
  if (!viewport) return null
  const minX = viewportValue(viewport, 'minX')
  const minY = viewportValue(viewport, 'minY')
  const maxX = viewportValue(viewport, 'maxX')
  const maxY = viewportValue(viewport, 'maxY')
  const centerX = minX + viewportValue(viewport, 'width') / 2
  const centerY = minY + viewportValue(viewport, 'height') / 2
  const pageShapes = (mainEditor.getCurrentPageShapes?.() || [])
    .filter((s: any) => s?.type === 'svg-page' && typeof s?.props?.pageIndex === 'number')

  let bestPage: { shape: any; bounds: any; score: number } | null = null
  for (const shape of pageShapes) {
    const bounds = mainEditor.getShapePageBounds?.(shape.id)
    const x = boundsValue(bounds, 'x')
    const y = boundsValue(bounds, 'y')
    const w = boundsValue(bounds, 'w')
    const h = boundsValue(bounds, 'h')
    if (!w || !h) continue
    const intersects = x + w > minX && x < maxX && y + h > minY && y < maxY
    if (!intersects) continue
    const clampedX = Math.max(x, Math.min(centerX, x + w))
    const clampedY = Math.max(y, Math.min(centerY, y + h))
    const score = Math.hypot(centerX - clampedX, centerY - clampedY)
    if (!bestPage || score < bestPage.score) bestPage = { shape, bounds, score }
  }
  if (!bestPage) return null

  const pageNum = bestPage.shape.props.pageIndex + 1
  const pageY = boundsValue(bestPage.bounds, 'y')
  const pageH = boundsValue(bestPage.bounds, 'h')
  const localY = Math.max(0, Math.min(centerY - pageY, pageH))
  const pdfY = Math.max(0, Math.min(SYNCTEX_MAX_Y, localY / (pageH / PDF_HEIGHT) - SYNCTEX_VIEWBOX_OFFSET))
  let bestLine: { file: string; line: number; dist: number } | null = null
  for (const [key, entry] of Object.entries(lookup.lines || {})) {
    if (entry.page !== pageNum) continue
    if (!isUsableLookupEntry(entry)) continue
    const parsed = parseLookupLineKey(key, lookup)
    if (!Number.isFinite(parsed.line)) continue
    const dist = Math.abs(entry.y - pdfY)
    if (!bestLine || dist < bestLine.dist) bestLine = { ...parsed, dist }
  }
  return bestLine ? { file: bestLine.file, line: bestLine.line, page: pageNum, source: 'synctex' as const, anchored: true } : null
}

function htmlSourceAnchorForViewport(mainEditor: any): (HtmlSourceLineAnchor & { source: 'html-page' }) | null {
  if (!mainEditor) return null
  const viewport = mainEditor.getViewportPageBounds?.()
  if (!viewport) return null
  const minX = viewportValue(viewport, 'minX')
  const minY = viewportValue(viewport, 'minY')
  const maxX = viewportValue(viewport, 'maxX')
  const maxY = viewportValue(viewport, 'maxY')
  const centerX = minX + viewportValue(viewport, 'width') / 2
  const centerY = minY + viewportValue(viewport, 'height') / 2
  const pageShapes = (mainEditor.getCurrentPageShapes?.() || [])
    .filter((s: any) => s?.type === 'html-page' && typeof s?.props?.source === 'string' && s.props.source)

  let bestPage: { shape: any; bounds: any; score: number } | null = null
  for (const shape of pageShapes) {
    const bounds = mainEditor.getShapePageBounds?.(shape.id)
    const x = boundsValue(bounds, 'x')
    const y = boundsValue(bounds, 'y')
    const w = boundsValue(bounds, 'w')
    const h = boundsValue(bounds, 'h')
    if (!w || !h) continue
    const intersects = x + w > minX && x < maxX && y + h > minY && y < maxY
    if (!intersects) continue
    const clampedX = Math.max(x, Math.min(centerX, x + w))
    const clampedY = Math.max(y, Math.min(centerY, y + h))
    const score = Math.hypot(centerX - clampedX, centerY - clampedY)
    if (!bestPage || score < bestPage.score) bestPage = { shape, bounds, score }
  }
  if (!bestPage) return null
  const anchor = htmlSourceLineAnchorAtCanvasPoint(bestPage.shape, bestPage.bounds, { x: centerX, y: centerY })
  return anchor ? { ...anchor, source: 'html-page' as const } : null
}

// Whether `file` is part of the document the anchor came from: the page's own
// source or a file its render includes (for both HTML pages and TeX targets).
// A separate root or side file opened for its own sake stays on its own file.
function fileBelongsToAnchorDocument(
  file: string,
  anchor: { file?: string; shapeId?: string; source?: string },
  lookup: LookupData | null,
) {
  const current = normalizeFile(file)
  const target = normalizeFile(anchor.file || '')
  if (!current || !target) return false
  if (current === target) return true
  if (anchor.source === 'synctex') {
    return filesShareTexDocument(lookup, current, target)
  }
  if (anchor.source !== 'html-page' || !anchor.shapeId) return false
  const mainEditor = typeof window === 'undefined' ? undefined
    : (window as Window & { __tldraw_editor__?: { getShape?: (id: string) => { props?: { source?: string } } | undefined } }).__tldraw_editor__
  const page = mainEditor?.getShape?.(anchor.shapeId)
  if (normalizeFile(page?.props?.source || '') === current) return true
  const doc = htmlIframeElements.get(anchor.shapeId)?.contentDocument
  return !!doc && htmlDocumentHasSourceFile(doc, current)
}

// The rendered pages on the canvas that show `file`: the page's own source or
// a file its render includes.
function htmlPagesShowingFile(file: string): Array<{ shape: { id: string; type?: string; props?: { source?: string; url?: string; h?: number } }; doc: Document; pageFile: string }> {
  const mainEditor = typeof window === 'undefined' ? undefined
    : (window as Window & { __tldraw_editor__?: HtmlCenteringEditor }).__tldraw_editor__
  const wanted = normalizeFile(file)
  const pages: Array<{ shape: { id: string; type?: string; props?: { source?: string; url?: string; h?: number } }; doc: Document; pageFile: string }> = []
  for (const shape of mainEditor?.getCurrentPageShapes?.() || []) {
    if (shape?.type !== 'html-page') continue
    let doc: Document | null = null
    try { doc = htmlIframeElements.get(String(shape.id))?.contentDocument || null } catch { doc = null }
    if (!doc) continue
    const pageFile = normalizeFile(shape.props?.source || '')
    if (pageFile === wanted || htmlDocumentHasSourceFile(doc, wanted)) pages.push({ shape, doc, pageFile })
  }
  return pages
}

const HEADING_SELECTOR = ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6'

/**
 * What a reader calls the place a source line is in: the slide's or section's
 * title as the rendered page shows it, or for TeX the nearest sectioning or
 * frame title above the line. Null when nothing names it.
 */
function placeTitleForSourceLine(file: string, line: number, sourceText: string): string | null {
  for (const { doc, pageFile } of htmlPagesShowingFile(file)) {
    let section: Element | null | undefined = htmlMarkedElementNear(doc, pageFile, normalizeFile(file), line)?.closest('section')
    while (section) {
      const heading = section.querySelector(HEADING_SELECTOR)
      const text = (heading?.textContent || '').replace(/\s+/g, ' ').trim()
      if (text) return text
      section = section.parentElement?.closest('section')
    }
  }
  if (/\.(tex|ltx)$/i.test(file)) {
    const lines = sourceText.split('\n')
    for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
      const title = lines[i].match(/\\(?:frametitle|(?:sub)*section|chapter)\*?\{([^}]*)\}/)?.[1]?.trim()
      if (title) return title
    }
  }
  return null
}

// Each deck frame's shown fragments, by shape.
function deckFragmentsByShape(mainEditor: any): Map<string, string> {
  return new Map((mainEditor.getCurrentPageShapes?.() || [])
    .filter((shape: any) => shape.type === 'html-page')
    .map((shape: any) => [String(shape.id), deckFragmentsKey(String(shape.id))]))
}

// Where the reader has put themselves: the camera and the fragments they have
// stepped to. Only a change here moves the editor. A rebuild is not on it: it
// swaps every frame's URL and re-measures the slides, and when it counted as
// navigation, each save scrolled the line being typed out of the editor.
function readerPositionKey(mainEditor: any): string {
  const camera = mainEditor.getCamera?.()
  return JSON.stringify([camera?.x, camera?.y, camera?.z,
    ...(mainEditor.getCurrentPageShapes?.() || [])
      .filter((shape: any) => shape.type === 'html-page')
      .map((shape: any) => [shape.id,
        Array.from(htmlIframeElements.get(shape.id)?.contentDocument?.querySelectorAll('.fragment.visible') || [])
          .map(el => `${el.closest('section')?.id}:${el.getAttribute('data-fragment-index')}`)]),
  ])
}

function centerDocumentOnSourceLine(
  mainEditor: any,
  lookup: LookupData | null,
  file: string,
  line: number,
  recordDeparture = false,
) {
  if (mainEditor?.getCameraOptions?.().isLocked) return null
  const entry = sourceLineToEditorCanvas(mainEditor, lookup, file, line)
  if (!mainEditor || !entry) return null
  const camera = mainEditor.getCamera?.() || { x: 0, y: 0, z: 1 }
  const viewport = mainEditor.getViewportScreenBounds?.()
  const viewportH = Number(viewport?.h ?? viewport?.height ?? window.innerHeight)
  const nextCamera = {
    x: camera.x,
    y: -entry.canvasY + viewportH / (2 * camera.z),
    z: camera.z,
  }
  if (recordDeparture) {
    recordPlaceDeparture(mainEditor)
    beginJump(mainEditor).setCamera(nextCamera, { animation: { duration: 0 } })
  } else {
    mainEditor.setCamera?.(nextCamera, { animation: { duration: 0 } })
  }
  return entry
}

// The html-page equivalent of the synctex centering above: same camera move,
// same instant animation, sourced from the rendered block's source-line
// anchor instead of the synctex lookup. Where the render carries no anchors
// (a Quarto page with no `line-N` / `data-source-line` blocks) this resolves
// to null and the wheel is a no-op — the same degradation the synctex path
// has where the lookup has no entry.
type HtmlCenteringEditor = {
  getCurrentPageShapes?: () => Array<{ id: string; type?: string; props?: { source?: string; url?: string } }>
  getShapePageBounds?: (id: string) => unknown
  getCamera?: () => { x: number; y: number; z: number }
  getCameraOptions?: () => { isLocked?: boolean }
  getViewportScreenBounds?: () => { w?: number; width?: number; h?: number; height?: number } | undefined
  setCamera?: (camera: { x: number; y: number; z: number }, options?: { animation?: { duration: number } }) => void
}

// Most source lines carry no marker in the rendered page (blank lines, code,
// tables, display math). Asking for exactly the wanted line stalled editor
// scrolling on the first unmarked one, so step from it in the scroll direction
// to the nearest marked line.
const HTML_LINE_SEARCH = 60

function centerDocumentOnHtmlSourceLine(
  mainEditor: HtmlCenteringEditor | null | undefined,
  file: string,
  line: number,
  direction = 1,
  preferredShapeId?: string,
  followedSlide?: { current: string | null },
  recordDeparture = false,
) {
  if (!mainEditor || mainEditor.getCameraOptions?.().isLocked) return null
  const shapes = [...(mainEditor.getCurrentPageShapes?.() || [])]
  if (preferredShapeId) shapes.sort((a, b) => Number(b.id === preferredShapeId) - Number(a.id === preferredShapeId))
  // A file the page includes has no shape of its own: it is shown by the page
  // whose render carries its blocks.
  const shape = htmlShapeForSourceFile(shapes, file, preferredShapeId)
    || shapes.find((s) => {
      if (s?.type !== 'html-page') return false
      const doc = htmlIframeElements.get(String(s.id))?.contentDocument
      return !!doc && htmlDocumentHasSourceFile(doc, file)
    })
    || null
  if (!shape) return null
  const bounds = mainEditor.getShapePageBounds?.((shape as { id: string }).id)
  const step = direction < 0 ? -1 : 1
  let positioned: ReturnType<typeof htmlSourceLineCanvasPosition> = null
  for (let i = 0; i <= HTML_LINE_SEARCH; i++) {
    const candidate = line + i * step
    if (candidate < 1) break
    const hit = htmlSourceLineCanvasPosition(shape, bounds, candidate, file)
    if (!hit) break
    if (hit.anchored) { positioned = hit; break }
  }
  if (!positioned || !positioned.anchored) return null
  const camera = mainEditor.getCamera?.() || { x: 0, y: 0, z: 1 }
  const viewport = mainEditor.getViewportScreenBounds?.()
  const viewportH = Number(viewport?.h ?? viewport?.height ?? window.innerHeight)
  const viewportW = Number(viewport?.w ?? viewport?.width ?? window.innerWidth)
  const deck = shape.props?.url?.includes('_tldaDeck=1')
  const horizontalDeck = deck && !shape.props?.url?.includes('_tldaWriting=1')
  if (deck && positioned.slide) {
    const { indexh, indexv } = positioned.slide
    const target = htmlIframeElements.get(shape.id)?.contentWindow
    const key = `${shape.id}:${indexh}:${indexv}`
    // Moving within one slide must preserve both its framing and the manual
    // fragment position. Follow changes slides only at a source boundary.
    if (followedSlide?.current === key) return positioned
    if (followedSlide) followedSlide.current = key
    target?.postMessage({ type: 'tlda-slide-goto', indexh, indexv }, '*')
  }
  const shapeX = boundsValue(bounds, 'x')
  const shapeW = boundsValue(bounds, 'w')
  const vpMinX = -camera.x
  const vpMaxX = vpMinX + viewportW / (camera.z || 1)
  const offscreenX = shapeW > 0 && (shapeX + shapeW <= vpMinX || shapeX >= vpMaxX)
  const nextCamera = {
    x: horizontalDeck
      ? -positioned.canvasX + viewportW / (2 * camera.z)
      : offscreenX
        ? -(shapeX + shapeW / 2) + viewportW / (2 * camera.z)
        : camera.x,
    y: deck && positioned.slide
      ? -positioned.slide.canvasTop + 40 / camera.z
      : -positioned.canvasY + viewportH / (2 * camera.z),
    z: camera.z,
  }
  if (recordDeparture) {
    const canvasEditor = mainEditor as unknown as Editor
    recordPlaceDeparture(canvasEditor)
    beginJump(canvasEditor).setCamera(nextCamera, { animation: { duration: 0 } })
  } else {
    mainEditor.setCamera?.(nextCamera, { animation: { duration: 0 } })
  }
  return positioned
}

const outlineFlashSessions = new WeakMap<object, string>()

function pdfSpansToCanvasMarkForEditor(
  mainEditor: SourceCursorEditor | null | undefined,
  spans: SourceCursorPdfSpan[],
  sourceLine: number,
): SourceCursorLaserMark | null {
  if (!mainEditor) return null
  const strokes: SourceCursorLaserMark['strokes'] = []
  const pageShapes = (mainEditor.getCurrentPageShapes?.() || [])
    .filter((s) => s?.type === 'svg-page' && typeof s?.props?.pageIndex === 'number')
  for (const span of spans) {
    const pageShape = pageShapes.find((s) => Number(s.props?.pageIndex) + 1 === span.page)
    if (!pageShape) continue
    const bounds = mainEditor.getShapePageBounds?.(pageShape.id)
    const pageX = boundsValue(bounds, 'x')
    const pageY = boundsValue(bounds, 'y')
    const pageW = boundsValue(bounds, 'w')
    const pageH = boundsValue(bounds, 'h')
    if (!pageW || !pageH) continue
    const scaleX = pageW / PDF_WIDTH
    const scaleY = pageH / PDF_HEIGHT
    const x1 = pageX + (span.xStart + SYNCTEX_VIEWBOX_OFFSET) * scaleX
    const x2Raw = pageX + (span.xEnd + SYNCTEX_VIEWBOX_OFFSET) * scaleX
    const minW = 8 * scaleX
    const x2 = Math.abs(x2Raw - x1) < minW ? x1 + minW : x2Raw
    const y = pageY + (span.y + SYNCTEX_VIEWBOX_OFFSET) * scaleY + 4 * scaleY
    strokes.push({ x1, x2, y1: y, y2: y })
  }
  return strokes.length === 0 ? null : { strokes, line: sourceLine }
}

function htmlElementsToCanvasMarkForFile(sourceFile: string, sourceLine: number): SourceCursorLaserMark | null {
  const strokes: SourceCursorLaserMark['strokes'] = []
  for (const { shape } of htmlPagesShowingFile(sourceFile)) {
    const box = htmlRenderedElementForSourceLine(shape, sourceFile, sourceLine)
    if (!box) continue
    const pad = 3
    const x1 = box.x - pad, y1 = box.y - pad, x2 = box.x + box.w + pad, y2 = box.y + box.h + pad
    strokes.push({ x1, y1, x2, y2: y1, start: true }, { x1: x2, y1, x2, y2 }, { x1: x2, y1: y2, x2: x1, y2 }, { x1, y1: y2, x2: x1, y2: y1 })
  }
  return strokes.length ? { strokes, line: sourceLine } : null
}

async function fetchPdfCursorSpans(
  projectName: string,
  sourceFile: string,
  sourceLine: number,
  sourceColumn = 0,
): Promise<SourceCursorPdfSpan[] | null> {
  const res = await fetch(projectApiPath(projectName, '/source-cursor'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: sourceFile, line: sourceLine, column: sourceColumn }),
  })
  if (!res.ok) return null
  const payload = await res.json()
  return Array.isArray(payload?.pdfSpans) ? payload.pdfSpans : null
}

function flashOutlineCursorMark(mainEditor: SourceCursorEditor | null | undefined, mark: SourceCursorLaserMark | null) {
  if (!mainEditor?.scribbles) return
  const prev = outlineFlashSessions.get(mainEditor as object)
  if (prev) {
    outlineFlashSessions.delete(mainEditor as object)
    try {
      mainEditor.scribbles.clearSession?.(prev)
      mainEditor.scribbles.tick?.(16)
    } catch { /* ignore stale session */ }
  }
  if (!mark) return
  const alpha = Math.min(readLaserAlpha() || 0.45, 0.55)
  try {
    const sessionId = mainEditor.scribbles.startSession({
      selfConsume: true,
      idleTimeoutMs: 1200,
      fadeMode: 'grouped',
      fadeEasing: 'ease-in',
      fadeDurationMs: 900,
    })
    for (const points of cursorLaserPoints(mark.strokes)) {
      const scribble = mainEditor.scribbles.addScribbleToSession(sessionId, {
        color: 'laser', opacity: alpha, size: 6, taper: false, points,
      })
      mainEditor.scribbles.complete?.(scribble.id)
    }
    mainEditor.scribbles.tick?.(16)
    mainEditor.scribbles.extendSession?.(sessionId)
    outlineFlashSessions.set(mainEditor as object, sessionId)
  } catch {
    outlineFlashSessions.delete(mainEditor as object)
  }
}

export type CanvasSourceJumpResult = {
  kind: 'html' | 'synctex'
  file: string
  line: number
  canvasX?: number
  canvasY?: number
  shapeId?: string
}

export function jumpCanvasToSourceLineWithLookup(
  mainEditor: HtmlCenteringEditor | null | undefined,
  file: string,
  line: number,
  options: {
    lookup?: LookupData | null
    preferredShapeId?: string
    direction?: number
    followedSlide?: { current: string | null }
    recordDeparture?: boolean
  } = {},
): CanvasSourceJumpResult | null {
  if (!mainEditor || !file || !Number.isFinite(line) || line < 1) return null
  const htmlHit = centerDocumentOnHtmlSourceLine(
    mainEditor,
    file,
    line,
    options.direction ?? 1,
    options.preferredShapeId,
    options.followedSlide,
    options.recordDeparture ?? false,
  )
  if (htmlHit && htmlHit.anchored) {
    return {
      kind: 'html',
      file: htmlHit.file,
      line: htmlHit.line,
      canvasX: htmlHit.canvasX,
      canvasY: htmlHit.canvasY,
      shapeId: htmlHit.shapeId,
    }
  }
  const pdfHit = centerDocumentOnSourceLine(
    mainEditor,
    options.lookup ?? null,
    file,
    line,
    options.recordDeparture ?? false,
  )
  if (pdfHit) {
    return {
      kind: 'synctex',
      file: pdfHit.file,
      line: pdfHit.line,
      canvasX: pdfHit.canvasX,
      canvasY: pdfHit.canvasY,
    }
  }
  return null
}

export async function canJumpCanvasToSourceLine(
  mainEditor: HtmlCenteringEditor | null | undefined,
  projectName: string | null | undefined,
  file: string,
): Promise<boolean> {
  if (!mainEditor || !file) return false
  const shapes = mainEditor.getCurrentPageShapes?.() || []
  if (htmlShapeForSourceFile(shapes, file) || htmlPagesShowingFile(file).length > 0) return true
  if (!projectName || !shapes.some(shape => shape?.type === 'svg-page')) return false
  const lookup = await loadProjectLookup(projectName)
  return lookupSourceLine(lookup, file, 1) !== null
}

export async function jumpCanvasToSourceLine(
  mainEditor: (HtmlCenteringEditor & SourceCursorEditor) | null | undefined,
  projectName: string | null | undefined,
  file: string,
  line: number,
  options: {
    lookup?: LookupData | null
    preferredShapeId?: string
    direction?: number
    followedSlide?: { current: string | null }
    recordDeparture?: boolean
    flash?: boolean
  } = {},
): Promise<CanvasSourceJumpResult | null> {
  if (!mainEditor || !file || !Number.isFinite(line) || line < 1) return null
  const preferredShapeId = options.preferredShapeId ?? htmlSourceAnchorForViewport(mainEditor)?.shapeId
  let hit = jumpCanvasToSourceLineWithLookup(mainEditor, file, line, {
    lookup: options.lookup ?? null,
    preferredShapeId,
    direction: options.direction,
    followedSlide: options.followedSlide,
    recordDeparture: options.recordDeparture,
  })
  if (!hit && options.lookup === undefined) {
    const shapes = mainEditor.getCurrentPageShapes?.() || []
    const unmountedHtml = htmlShapeForSourceFile(shapes, file, preferredShapeId)
    if (unmountedHtml && !htmlIframeElements.get(unmountedHtml.id)?.contentDocument && !mainEditor.getCameraOptions?.().isLocked) {
      // Off-screen html-page columns have no mounted iframe until panned into
      // view. Bring the column onscreen (recording Back once), wait briefly for
      // its iframe to mount, then refine to the exact source line.
      const bounds = mainEditor.getShapePageBounds?.(unmountedHtml.id)
      const bx = boundsValue(bounds, 'x')
      const by = boundsValue(bounds, 'y')
      const bw = boundsValue(bounds, 'w')
      if (bw > 0) {
        const camera = mainEditor.getCamera?.() || { x: 0, y: 0, z: 1 }
        const viewport = mainEditor.getViewportScreenBounds?.()
        const viewportW = Number(viewport?.w ?? viewport?.width ?? window.innerWidth)
        const targetCamera = {
          x: -(bx + bw / 2) + viewportW / (2 * (camera.z || 1)),
          y: -by + 40 / (camera.z || 1),
          z: camera.z,
        }
        if (options.recordDeparture) {
          const canvasEditor = mainEditor as unknown as Editor
          recordPlaceDeparture(canvasEditor)
          beginJump(canvasEditor).setCamera(targetCamera, { animation: { duration: 0 } })
        } else {
          mainEditor.setCamera?.(targetCamera, { animation: { duration: 0 } })
        }
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          const doc = htmlIframeElements.get(unmountedHtml.id)?.contentDocument
          if (doc?.readyState === 'complete' && doc.body) break
          await new Promise(resolve => window.setTimeout(resolve, 100))
        }
        hit = jumpCanvasToSourceLineWithLookup(mainEditor, file, line, {
          lookup: null,
          preferredShapeId: unmountedHtml.id,
          direction: options.direction,
          followedSlide: options.followedSlide,
          recordDeparture: false,
        })
      }
    } else if (projectName && shapes.some(shape => shape?.type === 'svg-page')) {
      const lookup = await loadProjectLookup(projectName)
      if (lookup) {
        hit = jumpCanvasToSourceLineWithLookup(mainEditor, file, line, {
          lookup,
          preferredShapeId,
          direction: options.direction,
          followedSlide: options.followedSlide,
          recordDeparture: options.recordDeparture,
        })
      }
    }
  }
  if (hit && options.flash) {
    if (hit.kind === 'html') {
      flashOutlineCursorMark(mainEditor, htmlElementsToCanvasMarkForFile(file, hit.line))
    } else if (projectName) {
      void fetchPdfCursorSpans(projectName, file, hit.line, 0)
        .then(spans => {
          if (spans) flashOutlineCursorMark(mainEditor, pdfSpansToCanvasMarkForEditor(mainEditor, spans, hit.line))
        })
        .catch(() => { /* ignore transient cursor span fetch */ })
    }
  }
  return hit
}

/** The source file and line at the middle of what the reader has on screen. */
export async function sourcePlaceForCanvas(canvas: unknown, projectName: string) {
  const mainEditor = canvas as HtmlCenteringEditor
  const html = htmlSourceAnchorForViewport(mainEditor)
  if (html?.anchored && html.line != null) return { file: normalizeFile(html.file), line: html.line }
  if (!mainEditor.getCurrentPageShapes?.().some(shape => shape?.type === 'svg-page')) return null
  const anchor = sourceAnchorForViewport(mainEditor, await loadProjectLookup(projectName))
  return anchor?.anchored && anchor.line != null ? { file: normalizeFile(anchor.file), line: anchor.line } : null
}

export async function activeSourceLineForCanvas(
  mainEditor: HtmlCenteringEditor | null | undefined,
  projectName: string | null | undefined,
  file: string,
): Promise<number | null> {
  if (!mainEditor || !file) return null
  const wanted = normalizeFile(file)
  const htmlAnchor = htmlSourceAnchorForViewport(mainEditor)
  if (htmlAnchor?.anchored && htmlAnchor.line != null && normalizeFile(htmlAnchor.file) === wanted) {
    return htmlAnchor.line
  }
  const shapes = mainEditor.getCurrentPageShapes?.() || []
  if (!projectName || !shapes.some(shape => shape?.type === 'svg-page')) return null
  const lookup = await loadProjectLookup(projectName)
  const texAnchor = sourceAnchorForViewport(mainEditor, lookup)
  if (texAnchor?.anchored && normalizeFile(texAnchor.file) === wanted) return texAnchor.line
  return null
}

type SourceCursorLaserMark = {
  // `start` begins a separate scribble, so two outlines are not joined by a line.
  strokes: Array<{ x1: number; y1: number; x2: number; y2: number; start?: boolean }>
  line: number
}

type SourceCursorPdfSpan = {
  page: number
  line: number
  xStart: number
  xEnd: number
  y: number
}

type SourceCursorPageShape = {
  id: string
  type?: string
  props?: { pageIndex?: number }
}

type SourceCursorEditor = {
  getCurrentPageShapes?: () => SourceCursorPageShape[]
  getShapePageBounds?: (id: string) => unknown
  scribbles?: {
    startSession: (options: Record<string, unknown>) => string
    addScribbleToSession: (sessionId: string, options: Record<string, unknown>) => { id: string }
    clearSession?: (sessionId: string) => void
    complete?: (scribbleId: string) => void
    extendSession?: (sessionId: string) => void
    tick?: (ms: number) => void
  }
}

function sourceCursorEditor(fallback: unknown): SourceCursorEditor {
  return ((typeof window !== 'undefined' && (window as Window & { __tldraw_editor__?: SourceCursorEditor }).__tldraw_editor__) || fallback || {}) as SourceCursorEditor
}

export function FleetSourceEditorComponent({ shape }: { shape: any }) {
  const editor = useEditor()
  const doc = useContext(ProjectContext)
  const styleVars = useFleetStyleVars()
  const useVim = useSyncExternalStore(subscribeVimMode, getVimMode)
  const motion = useSyncExternalStore(subscribePref, () => getPref('source-editor-motion'))
  const followSource = motion === 'follow'
  const motionRef = useRef(motion)
  motionRef.current = motion
  const saveTrigger = useSyncExternalStore(subscribePref, () => getPref('source-save-trigger'))
  const saveTriggerRef = useRef(saveTrigger)
  saveTriggerRef.current = saveTrigger
  // The settings view's other choices, so its radios redraw when they change.
  useSyncExternalStore(subscribePref, () => getPref('source-click-target'))
  const lastReaderKeyRef = useRef<string | null>(null)
  const lastReaderPartsRef = useRef<{ camera: string; fragments: Map<string, string> } | null>(null)
  // Follow off: where the deck is, and which lines the editor shows.
  const [deckAnchor, setDeckAnchor] = useState<{ file: string; line: number | null; title: string | null } | null>(null)
  const [editorLines, setEditorLines] = useState<{ first: number; last: number; cursor: number } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // How far, in the shape's own pixels, its right edge runs past the window.
  // The button panel and the status line's offers sit at that edge, so they
  // move in by this much rather than sit off-screen.
  const [offscreenRight, setOffscreenRight] = useState(0)
  // A Cmd-click that names another file waits here for that file to load.
  const pendingJumpRef = useRef<SourceJump | null>(null)
  // So does an outline opened on another file, or the place Back returns to.
  const pendingPlaceRef = useRef<EditorPlace | null>(null)
  const roomTextRef = useRef<Y.Text | null>(null)
  // Follow is going on to another file of the paper, in the outline it was in.
  const outlineGoesOnRef = useRef(false)
  const linkedReview = useRef<ReturnType<typeof followReview> | null>(null)
  const [review, setReview] = useState(false)
  const [prose, setProse] = useState(false)
  const [paper] = useState(() => atom<ReturnType<typeof paperSuggestions>>('paper suggestions', []))
  const [pendingPaper] = useState(() => atom<PendingPaperReview | null>('pending paper suggestions', null))
  const [proseStatus, setProseStatus] = useState('')
  const [checkedRevision, setCheckedRevision] = useState('')
  const [feedback, setFeedback] = useState<ReturnType<typeof reviewFeedback>>(null)
  const [unmatched, setUnmatched] = useState('')
  const reviewRef = useRef(false)
  function toggleReview(enabled: boolean) {
    if (!enabled) setProse(false)
    reviewRef.current = enabled
    setReview(enabled)
    cmViewRef.current?.dispatch({ effects: reviewing.of(enabled) })
  }
  const containerRef = useRef<HTMLDivElement>(null)
  const cmHostRef = useRef<HTMLDivElement>(null)
  const cmViewRef = useRef<EditorView | null>(null)
  // The editor selection "Extract to outline" would take (TeX sources only).
  const [outlineSelection, setOutlineSelection] = useState<OutlineSelectionSpan | null>(null)
  const [outlineExtractError, setOutlineExtractError] = useState('')
  const readingCompartment = useRef(new Compartment())
  const readingExtensionRef = useRef<Extension>([])
  const incomingEditabilityRef = useRef(new Compartment())
  const sourceLoadGenerationRef = useRef(0)
  const secondaryCmHostRef = useRef<HTMLDivElement>(null)
  const secondaryCmViewRef = useRef<EditorView | null>(null)
  const cmKeydownCleanupRef = useRef<(() => void) | null>(null)
  const cmPanelCleanupRef = useRef<(() => void) | null>(null)
  const writeTimerRef = useRef<number | null>(null)
  const saveSeqRef = useRef(0)
  const [file, setFile] = useState(() => normalizeFile(shape.props.file))
  const fileRef = useRef(file)
  fileRef.current = file
  const isQmd = /\.qmd$/i.test(file || '')
  const isPaper = isPaperSource(file)
  const [paperSections, setPaperSections] = useState<PaperSection[]>([])
  const [paperScope, setPaperScope] = useState('')
  const paperScopeRef = useRef(paperScope)
  paperScopeRef.current = paperScope
  const initialFaceState = useMemo(() => readPersistedQmdFaceState(doc?.projectName, file), [doc?.projectName, file])
  const [qmdFace, setQmdFace] = useState<QmdEditorFace>(initialFaceState.face)
  const [outlineDepth, setOutlineDepth] = useState<OutlineFoldDepth>(initialFaceState.outlineDepth)
  const [trackFocus, setTrackFocus] = useState<TrackFocus | null>(null)
  const [previewDepth, setPreviewDepth] = useState<PreviewOutlineDepth>(initialFaceState.previewDepth)
  const [previewNotes, setPreviewNotes] = useState<boolean>(initialFaceState.previewNotes)
  const [previewPictures, setPreviewPictures] = useState<boolean>(initialFaceState.previewPictures)
  const [prevEditFace, setPrevEditFace] = useState<'raw' | 'outline'>(initialFaceState.prevEditFace)
  const [previewSourceText, setPreviewSourceText] = useState('')
  const [previewActiveLine, setPreviewActiveLine] = useState<number>(() => Math.max(1, Number(shape.props.line || 1)))
  const [lockNotice, setLockNotice] = useState<string | null>(null)
  const lockNoticeTimerRef = useRef<number | null>(null)
  const [laserAlpha, setLaserAlpha] = useState(() => readLaserAlpha())
  const laserAlphaRef = useRef(laserAlpha)
  laserAlphaRef.current = laserAlpha
  const qmdFaceRef = useRef(qmdFace)
  qmdFaceRef.current = qmdFace
  const outlineDepthRef = useRef(outlineDepth)
  outlineDepthRef.current = outlineDepth
  const outlineNotesRef = useRef(previewNotes)
  useEffect(() => { outlineNotesRef.current = previewNotes }, [previewNotes])
  const projectMacros = useProjectPreambleMacros(doc?.projectName || '')

  const showLockNotice = (msg: string) => {
    setLockNotice(msg)
    if (lockNoticeTimerRef.current !== null) window.clearTimeout(lockNoticeTimerRef.current)
    lockNoticeTimerRef.current = window.setTimeout(() => {
      lockNoticeTimerRef.current = null
      setLockNotice(null)
    }, 3200)
  }
  useEffect(() => () => {
    if (lockNoticeTimerRef.current !== null) window.clearTimeout(lockNoticeTimerRef.current)
  }, [])

  useEffect(() => {
    const hydrated = readPersistedQmdFaceState(doc?.projectName, file)
    setPaperScope('')
    setPaperSections([])
    const goesOn = outlineGoesOnRef.current && isPaper
    outlineGoesOnRef.current = false
    setQmdFace(goesOn ? 'outline' : hydrated.face)
    setOutlineDepth(goesOn ? outlineDepthRef.current : hydrated.outlineDepth)
    setPreviewDepth(hydrated.previewDepth)
    setPreviewNotes(hydrated.previewNotes)
    setPreviewPictures(hydrated.previewPictures)
    setPrevEditFace(hydrated.prevEditFace)
  }, [doc?.projectName, file])

  useEffect(() => {
    if (!isQmd) return
    writePersistedQmdFaceState(doc?.projectName, file, {
      face: qmdFace,
      outlineDepth,
      previewDepth,
      previewNotes,
      previewPictures,
      prevEditFace,
    })
  }, [isQmd, doc?.projectName, file, qmdFace, outlineDepth, previewDepth, previewNotes, previewPictures, prevEditFace])
  const [documentVersions, setDocumentVersions] = useState<DocumentVersion[]>([])
  const [activeDocumentVersion, setActiveDocumentVersion] = useState<DocumentVersion | null>(null)
  const [versionPickerBusy, setVersionPickerBusy] = useState(false)
  const [sourceSplit, setSourceSplit] = useState<SourceSplit | null>(null)
  const [trackedAnchor, setTrackedAnchor] = useState(() => ({
    file: normalizeFile(shape.props.file),
    line: Math.max(1, Number(shape.props.line || 1)),
    page: 0,
    anchored: true,
  } as TrackedSourceAnchor))
  const trackedAnchorRef = useRef(trackedAnchor)
  const sourceScrollUntilRef = useRef(0)
  const followedSlideRef = useRef<string | null>(null)
  const sourceScrollRafRef = useRef<number | null>(null)
  const sourceDrivenPositionRef = useRef<string | null>(null)
  const [vimMode, setVimModeState] = useState('normal')
  const [status, setStatus] = useState<'loading' | 'ready' | 'dirty' | 'syncing' | 'synced' | 'error'>('loading')
  const [statusText, setStatusText] = useState('Loading source...')
  const [sourceConnectionNotice, setSourceConnectionNotice] = useState('')
  const sourceErrorConditionId = useMemo(() => `source-editor:${shape.id}`, [shape.id])
  // Conflicts have a source. `serverConflictFiles` is what the project reports
  // (today: Overleaf's); `heldConflictFile` is the one this editor is holding
  // right now from its own rejected write. They are separate because the project
  // poll replaces its own list wholesale and would otherwise wipe ours. When the
  // server represents conflicts per peer, the second collapses into the first.
  const [serverConflictFiles, setServerConflictFiles] = useState<string[]>([])
  const [heldConflictFile, setHeldConflictFile] = useState<string | null>(null)
  const conflictFiles = useMemo(
    () => (heldConflictFile && !serverConflictFiles.includes(heldConflictFile)
      ? [...serverConflictFiles, heldConflictFile]
      : serverConflictFiles),
    [serverConflictFiles, heldConflictFile],
  )
  const [sourceHasConflictMarkers, setSourceHasConflictMarkers] = useState(false)
  const [conflictMergeActive, setConflictMergeActive] = useState(false)
  // What the notice says about a held conflict: the server's rows for the
  // project, the accepted text a marker-free hold is held against, the editor's
  // text, the marker text behind a merge view and the side it shows, the head a
  // stale-base rejection named, and a tick bumped on each held-conflict status.
  const [serverConflictRows, setServerConflictRows] = useState<ServerConflictRow[]>([])
  const [conflictAccepted, setConflictAccepted] = useState<{ key: string; text: string | null; revision: string | null; error: string | null } | null>(null)
  const [conflictDocText, setConflictDocText] = useState('')
  const [conflictRaw, setConflictRaw] = useState<{ text: string; side: ConflictSide }>({ text: '', side: 'ours' })
  const [conflictRevision, setConflictRevision] = useState<string | null>(null)
  const [conflictHeldTick, setConflictHeldTick] = useState(0)
  const [choiceKeepsBoth, setChoiceKeepsBoth] = useState(false)
  const conflictLinesRef = useRef<{ from: number; to: number }[]>([])
  const conflictScrolledRef = useRef<string | null>(null)
  const [choosingIncoming, setChoosingIncoming] = useState(false)
  const statusRef = useRef(status)
  const statusTextRef = useRef(statusText)
  const buildQueuedRef = useRef(false)
  const heldConflictFileRef = useRef<string | null>(heldConflictFile)
  const sourceConnectionNoticeRef = useRef(sourceConnectionNotice)
  const lookupRef = useRef<LookupData | null>(null)
  const conflictFilesRef = useRef<string[]>([])
  const conflictRawTextRef = useRef('')
  const conflictSideRef = useRef<ConflictSide>('ours')
  const savedTextRef = useRef('')
  const fullSourceRef = useRef('')
  const loadedSourceRevisionRef = useRef<string | null>(null)
  const sourceFilesRef = useRef<string[] | null>(null)
  const sourceFilesPromiseRef = useRef<Promise<string[]> | null>(null)
  const projectInfoRef = useRef<any | null>(null)
  const sourceWindowRef = useRef({ startLine: 1, endLine: 1, targetLine: 1, text: '' })
  const vimModeRef = useRef(vimMode)
  const laserSessionRef = useRef<string | null>(null)
  const cursorLaserSeqRef = useRef(0)
  const voiceSessionRef = useRef<{ view: EditorView } | null>(null)
  const voiceApplyingRef = useRef(false)
  const voiceUpdateRef = useRef<((from: number, to: number, text: string) => void) | null>(null)
  const voiceStopRef = useRef<(() => void) | null>(null)
  const queueWriteRef = useRef<((text: string) => void) | null>(null)
  const flushWriteRef = useRef<(() => void) | null>(null)
  // The open file's room socket. A send asked for while it is unreachable is
  // owed to that room (flushOwed), sent when it reconnects, and gone with it.
  const sourceRoomSocketRef = useRef<{ send: (data: string) => boolean; close: () => void; readonly readyState: number; flushOwed: boolean } | null>(null)
  const sourceRoomDisconnectReasonRef = useRef('Source room is not connected')
  // Where reconnecting is now: 'Attempting now.' or the next attempt's time.
  const sourceRoomReconnectRef = useRef('')
  // True only while a collaborator's update is being applied to the Y.Doc, which
  // dispatches it into the editor synchronously.
  const sourceRoomRemoteUpdateRef = useRef(false)

  // One edit, computed by voice.mjs, applied here. This used to carry its own
  // from/to session span and replace all of it with the entire spoken text on
  // every update — the same shape that let finalized words be rewritten in a note.
  if (!voiceUpdateRef.current) {
    voiceUpdateRef.current = (from: number, to: number, text: string) => {
      const session = voiceSessionRef.current
      if (!session) return
      const view = session.view
      const insert = String(text || '')
      const len = view.state.doc.length
      const f = Math.max(0, Math.min(from, len))
      const t = Math.max(f, Math.min(to, len))
      voiceApplyingRef.current = true
      try {
        // The reader's own dictation: typed input, not another editor's edit.
        view.dispatch({ changes: { from: f, to: t, insert }, selection: { anchor: f + insert.length }, userEvent: 'input.type' })
      } finally {
        requestAnimationFrame(() => { voiceApplyingRef.current = false })
      }
    }
  }
  if (!voiceStopRef.current) {
    voiceStopRef.current = () => {
      voiceSessionRef.current = null
    }
  }

  const activateVoiceEditor = (view: EditorView | null, label = 'editor') => {
    if (!getPref('source-editor-voice-target') || !view || view.state.readOnly) return
    voiceSessionRef.current = { view }
    // Vim search owns an input inside this view. Keep that input focused while
    // updating the voice target instead of closing it by refocusing content.
    if (!view.dom.contains(document.activeElement)) view.focus()
    setVoiceAccumulator({
      applyEdit: voiceUpdateRef.current!,
      getCursor: () => voiceSessionRef.current?.view.state.selection.main.head ?? 0,
      onStop: voiceStopRef.current!,
      label,
    })
  }

  useEffect(() => {
    const onUpdate = voiceUpdateRef.current
    const unsubscribe = subscribePref(() => {
      if (!getPref('source-editor-voice-target')) {
        voiceSessionRef.current = null
        if (onUpdate) clearVoiceAccumulator(onUpdate)
      }
    })
    return () => {
      unsubscribe()
      if (onUpdate) clearVoiceAccumulator(onUpdate)
    }
  }, [])

  useEffect(() => {
    const onInsert = (event: Event) => {
      const detail = (event as CustomEvent<{
        project?: string
        assetPath?: string
        title?: string
        inserted?: boolean
        markdown?: string
      }>).detail
      if (!detail || detail.inserted || !detail.assetPath) return
      if (detail.project && doc?.projectName && detail.project !== doc.projectName) return
      const view = cmViewRef.current
      if (!view || view.state.readOnly) return
      const relPath = computeRelativeAssetPath(fileRef.current || '', detail.assetPath)
      const alt = String(detail.title || 'Capture').replace(/[\r\n\[\]]+/g, ' ').trim() || 'Capture'
      const md = `![${alt}](${relPath})`
      const sel = view.state.selection.main
      const before = sel.from > 0 ? view.state.sliceDoc(sel.from - 1, sel.from) : ''
      const after = sel.to < view.state.doc.length ? view.state.sliceDoc(sel.to, sel.to + 1) : ''
      const insert = `${before && before !== '\n' ? '\n' : ''}${md}${after && after !== '\n' ? '\n' : ''}`
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert },
        selection: { anchor: sel.from + insert.length },
        userEvent: 'input.type',
      })
      view.focus()
      detail.inserted = true
      detail.markdown = md
    }
    window.addEventListener('tlda-source-editor-insert', onInsert)
    return () => window.removeEventListener('tlda-source-editor-insert', onInsert)
  }, [doc?.projectName])

  useEffect(() => { statusRef.current = status }, [status])
  useEffect(() => { statusTextRef.current = statusText }, [statusText])
  useEffect(() => { heldConflictFileRef.current = heldConflictFile }, [heldConflictFile])
  useEffect(() => { sourceConnectionNoticeRef.current = sourceConnectionNotice }, [sourceConnectionNotice])
  useEffect(() => { buildQueuedRef.current = false }, [doc?.projectName, file])
  useEffect(() => { trackedAnchorRef.current = trackedAnchor }, [trackedAnchor])
  useEffect(() => { vimModeRef.current = vimMode }, [vimMode])
  useEffect(() => {
    conflictFilesRef.current = conflictFiles
    // A hold can arrive without a document transaction. Start its notice with
    // the current buffer, then keep it current only while the hold is active.
    if (conflictFiles.includes(normalizeFile(file))) setConflictDocText(fullSourceRef.current)
  }, [conflictFiles, file])
  useEffect(() => {
    if (status !== 'error' && !sourceConnectionNotice) {
      clearChromeCondition(sourceErrorConditionId)
      return
    }
    // Transport loss must not replace a rejected save or clear it on reconnect.
    setChromeCondition({
      id: sourceErrorConditionId,
      topic: 'input',
      severity: status === 'error' ? 'error' : 'warning',
      text: status === 'error' ? statusText || 'Source editor failed' : sourceConnectionNotice,
    })
    return () => clearChromeCondition(sourceErrorConditionId)
  }, [sourceErrorConditionId, status, statusText, sourceConnectionNotice])
  useEffect(() => {
    sourceFilesRef.current = null
    sourceFilesPromiseRef.current = null
    setActiveDocumentVersion(null)
  }, [doc?.projectName])

  useEffect(() => {
    if (!doc?.projectName) return
    let cancelled = false
    void fetch(projectApiPath(doc.projectName, '/remotes'))
      .then(async res => {
        if (!res.ok) throw new Error(`remotes ${res.status}`)
        const payload = await res.json()
        const versions: DocumentVersion[] = Array.isArray(payload?.remotes)
          ? payload.remotes.flatMap((remote: any) => Array.isArray(remote?.branches)
              ? remote.branches.flatMap((branch: any) => (
                  typeof remote?.name === 'string'
                  && typeof branch?.name === 'string'
                  && typeof branch?.commit === 'string'
                    ? [{
                        remote: remote.name,
                        branch: branch.name,
                        commit: branch.commit,
                        selected: branch.selected === true,
                        writable: branch.writable === true || remote.writable === true,
                      }]
                    : []
                ))
              : [])
          : []
        if (!cancelled) {
          setDocumentVersions(versions)
          setActiveDocumentVersion(current => current ?? versions.find(version => version.selected) ?? null)
        }
      })
      .catch(() => {
        if (!cancelled) setDocumentVersions([])
      })
    return () => { cancelled = true }
  }, [doc?.projectName])

  const pdfSpansToCanvasMark = (spans: SourceCursorPdfSpan[], sourceLine: number): SourceCursorLaserMark | null =>
    pdfSpansToCanvasMarkForEditor(sourceCursorEditor(editor), spans, sourceLine)

  // An outline around the rendered element each page shows for the line.
  const htmlElementsToCanvasMark = (sourceFile: string, sourceLine: number): SourceCursorLaserMark | null =>
    htmlElementsToCanvasMarkForFile(sourceFile, sourceLine)

  const computeCursorLaserMark = async (sourceFile: string, sourceLine: number, sourceColumn: number, seq: number) => {
    if (!doc?.projectName) return null
    const spans = await fetchPdfCursorSpans(doc.projectName, sourceFile, sourceLine, sourceColumn)
    if (seq !== cursorLaserSeqRef.current || !spans) return null
    return pdfSpansToCanvasMark(spans, sourceLine)
  }

  const clearCursorLaser = () => {
    const mainEditor = sourceCursorEditor(editor)
    const sessionId = laserSessionRef.current
    if (!sessionId) return
    laserSessionRef.current = null
    try {
      mainEditor?.scribbles?.clearSession?.(sessionId)
      mainEditor?.scribbles?.tick?.(16)
    } catch {
      laserSessionRef.current = null
    }
  }

  const emitCursorLaser = (mark: SourceCursorLaserMark | null) => {
    const mainEditor = sourceCursorEditor(editor)
    clearCursorLaser()
    const alpha = laserAlphaRef.current
    if (!mainEditor?.scribbles || !mark || !(alpha > 0)) return
    try {
      const sessionId = mainEditor.scribbles.startSession({
        selfConsume: false,
        idleTimeoutMs: 5000,
        fadeMode: 'grouped',
        fadeEasing: 'ease-in',
        fadeDurationMs: 900,
      })
      for (const points of cursorLaserPoints(mark.strokes)) {
        const scribble = mainEditor.scribbles.addScribbleToSession(sessionId, {
          color: 'laser', opacity: alpha, size: 6, taper: false, points,
        })
        mainEditor.scribbles.complete?.(scribble.id)
      }
      mainEditor.scribbles.tick?.(16)
      mainEditor.scribbles.extendSession?.(sessionId)
      laserSessionRef.current = sessionId
    } catch {
      clearCursorLaser()
    }
  }

  const updateCursorLaserFromView = (view: EditorView) => {
    try {
      const target = sourceCursorLaserTarget(trackedAnchorRef.current, file)
      const seq = cursorLaserSeqRef.current + 1
      cursorLaserSeqRef.current = seq
      if (!target) {
        clearCursorLaser()
        return
      }
      const docLine = view.state.doc.lineAt(view.state.selection.main.head)
      const sourceLine = docLine.number
      const sourceColumn = view.state.selection.main.head - docLine.from
      if (target === 'html') {
        emitCursorLaser(htmlElementsToCanvasMark(file, sourceLine))
        return
      }
      void computeCursorLaserMark(file, sourceLine, sourceColumn, seq)
        .then(mark => {
          if (seq === cursorLaserSeqRef.current) emitCursorLaser(mark)
        })
        .catch(() => {
          if (seq === cursorLaserSeqRef.current) clearCursorLaser()
        })
    } catch {
      clearCursorLaser()
    }
  }

  useEffect(() => {
    return () => clearCursorLaser()
  }, [])

  // The laser's other direction: the rendered element under the reader's
  // pointer marks its source block in the editor. Read from the canvas pointer
  // where a page lets the canvas take it, and from inside the page's frame
  // where the frame takes it itself.
  useEffect(() => {
    if (typeof window === 'undefined') return
    let frame: number | null = null
    let pending: (() => HtmlSourceBlock | null) | null = null
    let pointedActive = false
    const attached = new Map<Document, () => void>()
    const apply = (block: HtmlSourceBlock | null) => {
      const ours = !!block && normalizeFile(block.file) === normalizeFile(fileRef.current)
      if (!ours && !pointedActive) return
      pointedActive = ours
      showPointedBlock(cmViewRef.current, ours ? { from: block!.startLine, to: block!.endLine } : null)
    }
    const schedule = (read: () => HtmlSourceBlock | null) => {
      pending = read
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        const next = pending
        pending = null
        if (next) apply(next())
      })
    }
    const onCanvasPointer = (event: PointerEvent) => {
      const mode = classifyCanvasPointerForSourceTrack(event, containerRef.current)
      if (mode === 'ignore') return
      if (mode === 'clear') {
        if (pointedActive) schedule(() => null)
        return
      }
      if (!cmViewRef.current) return
      const mainEditor = (window as Window & { __tldraw_editor__?: { screenToPage?: (p: { x: number; y: number }) => { x: number; y: number } } }).__tldraw_editor__
      if (!mainEditor?.screenToPage) return
      const { clientX, clientY } = event
      schedule(() => {
        const point = mainEditor.screenToPage!({ x: clientX, y: clientY })
        for (const { shape } of htmlPagesShowingFile(fileRef.current)) {
          const block = htmlSourceBlockAtCanvasPoint(shape, point)
          if (block) return block
        }
        return null
      })
    }
    const attach = () => {
      const live = new Set<Document>()
      for (const { doc, pageFile } of htmlPagesShowingFile(fileRef.current)) {
        live.add(doc)
        if (attached.has(doc)) continue
        const onMove = (event: Event) => schedule(() => htmlSourceBlockOfTarget(event.target as Element, pageFile))
        const onLeave = () => schedule(() => null)
        doc.addEventListener('pointermove', onMove, { passive: true })
        doc.addEventListener('pointerleave', onLeave)
        attached.set(doc, () => {
          doc.removeEventListener('pointermove', onMove)
          doc.removeEventListener('pointerleave', onLeave)
        })
      }
      for (const [doc, detach] of attached) {
        if (!live.has(doc)) { detach(); attached.delete(doc) }
      }
    }
    attach()
    // Frames load and are replaced on rebuilds; a new document is picked up here.
    const interval = window.setInterval(attach, 1000)
    window.addEventListener('pointermove', onCanvasPointer, { capture: true, passive: true })
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('pointermove', onCanvasPointer, { capture: true })
      if (frame !== null) cancelAnimationFrame(frame)
      for (const detach of attached.values()) detach()
      attached.clear()
    }
  }, [])

  const isCurrentBufferDirtyOrBusy = useCallback(() => {
    const curFile = normalizeFile(fileRef.current)
    const curStatus = statusRef.current
    const conflicted = conflictFilesRef.current.includes(curFile)
      || Boolean(heldConflictFile && normalizeFile(heldConflictFile) === curFile)
    const pendingBuild = statusTextRef.current === 'Synced; build queued'
    const dirty = curStatus === 'dirty' || curStatus === 'syncing' || curStatus === 'error'
      || Boolean(sourceConnectionNotice)
      || Boolean(writeTimerRef.current)
    return { dirty, status: curStatus, conflicted, pendingBuild }
  }, [heldConflictFile, sourceConnectionNotice])

  const publishCursorToColumnSync = useCallback((view: EditorView | null, bumpTimestamp = true, explicitTick?: number) => {
    const projectName = doc?.projectName
    const curFile = normalizeFile(fileRef.current)
    if (!view || !projectName || !curFile) return
    const head = view.state.selection.main.head
    const docLine = view.state.doc.lineAt(Math.max(0, Math.min(head, view.state.doc.length)))
    const guard = isCurrentBufferDirtyOrBusy()
    publishSettledEditorCursor({
      editorId: shape.id,
      projectName,
      file: curFile,
      line: docLine.number,
      lineText: docLine.text,
      revision: loadedSourceRevisionRef.current,
      historical: Boolean(activeDocumentVersion && !activeDocumentVersion.writable),
      dirty: Boolean(guard.dirty || guard.conflicted || guard.pendingBuild),
      hasFocus: Boolean(view.hasFocus),
      ...(explicitTick !== undefined ? { updatedAt: explicitTick } : { bumpTimestamp }),
    })
  }, [doc?.projectName, shape.id, activeDocumentVersion, isCurrentBufferDirtyOrBusy])

  const jumpToSource = useCallback((target: SourceJump) => {
    if (target.outline) return goToPlaceRef.current(outlinePlace(target))
    const targetFile = normalizeFile(target.file)
    const view = cmViewRef.current
    if (target.highlightId && !reviewRef.current && (!activeDocumentVersion || activeDocumentVersion.writable)) toggleReview(true)
    if (view && targetFile === normalizeFile(file)) {
      pendingJumpRef.current = null
      placeCursor(view, target)
      if (!target.linked) publishCursorToColumnSync(view)
      return
    }
    const guard = isCurrentBufferDirtyOrBusy()
    if (
      target.linked
      || guard.dirty
      || guard.conflicted
      || guard.pendingBuild
      || (activeDocumentVersion && !activeDocumentVersion.writable)
    ) {
      return
    }
    pendingJumpRef.current = { ...target, file: targetFile }
    setFile(targetFile)
  }, [file, activeDocumentVersion, isCurrentBufferDirtyOrBusy, publishCursorToColumnSync])

  const followMarks = review && (!activeDocumentVersion || activeDocumentVersion.writable) && !settingsOpen
  useEffect(() => registerBrowserSourceEditor({
    shapeId: shape.id,
    projectName: () => doc?.projectName || null,
    onScreen: () => {
      const el = containerRef.current
      if (!el || !el.getClientRects().length) return false
      const rect = el.getBoundingClientRect()
      return rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight
        && getComputedStyle(el).visibility !== 'hidden'
    },
    jump: jumpToSource,
    draftState: () => {
      const curFile = normalizeFile(file)
      const curStatus = statusRef.current
      const conflicted = conflictFilesRef.current.includes(curFile)
        || Boolean(heldConflictFileRef.current && normalizeFile(heldConflictFileRef.current) === curFile)
      const dirty = curStatus === 'dirty' || curStatus === 'syncing' || curStatus === 'error'
        || Boolean(sourceConnectionNoticeRef.current)
        || Boolean(writeTimerRef.current)
      return {
        file: curFile,
        status: curStatus,
        conflicted,
        dirty,
        pendingBuild: buildQueuedRef.current,
      }
    },
    outline: !activeDocumentVersion || activeDocumentVersion.writable ? target => openOutlineRef.current(target) : undefined,
    here: () => {
      const place = placeHereRef.current()
      return { file: place.file, line: place.line, ...(place.face === 'outline' ? { outline: { section: place.scope, depth: place.depth } } : {}) }
    },
    follow: followMarks ? (id, location) => linkedReview.current?.local(id, location) : undefined,
    paper: followMarks ? () => paper.get() : undefined,
    pendingPaper: followMarks && prose ? () => pendingPaper.get() : undefined,
  }), [doc?.projectName, jumpToSource, shape.id, followMarks, paper, pendingPaper, prose, activeDocumentVersion])

  useEffect(() => {
    if (!followMarks) return
    const main = (window as Window & { __tldraw_editor__?: typeof editor }).__tldraw_editor__ || editor
    const follower = followReview(main, target => {
      const view = cmViewRef.current
      if (!view || view.composing || !reviewRef.current || statusRef.current === 'error' ||
          (view.hasFocus && normalizeFile(target.file) !== normalizeFile(file))) return
      if (statusRef.current === 'dirty' || statusRef.current === 'syncing') return 'defer'
      jumpToSource(target)
    }, passage => setUnmatched(passage ? 'Uncertain match · ' + passage : 'No matching source text found'))
    linkedReview.current = follower
    return () => {
      linkedReview.current = null
      follower.dispose()
    }
  }, [followMarks, editor, file, jumpToSource])

  useEffect(() => {
    if (status === 'synced') linkedReview.current?.retry()
    if (status === 'error') linkedReview.current?.cancel()
  }, [status])

  useEffect(() => {
    const unregister = registerColumnSyncEditor({
      editorId: shape.id,
      projectName: () => doc?.projectName || null,
      currentFile: () => normalizeFile(fileRef.current) || null,
      onScreen: () => {
        const el = containerRef.current
        if (!el || !el.getClientRects().length) return false
        const rect = el.getBoundingClientRect()
        return rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight
          && getComputedStyle(el).visibility !== 'hidden'
      },
      hasFocus: () => Boolean(cmViewRef.current?.hasFocus || secondaryCmViewRef.current?.hasFocus),
      isHistorical: () => Boolean(activeDocumentVersion && !activeDocumentVersion.writable),
      draftGuard: () => isCurrentBufferDirtyOrBusy(),
      jump: jumpToSource,
    })
    return () => {
      clearSettledEditorCursor(shape.id)
      unregister()
    }
  }, [shape.id, doc?.projectName, activeDocumentVersion, isCurrentBufferDirtyOrBusy, jumpToSource])

  useEffect(() => {
    notifyColumnSyncEditorStateChanged()
    if (cmViewRef.current) publishCursorToColumnSync(cmViewRef.current, false)
  }, [status, statusText, file, conflictFiles, heldConflictFile, sourceConnectionNotice, activeDocumentVersion, publishCursorToColumnSync])

  useEffect(() => {
    const measure = () => {
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const scale = rect.width / (el.offsetWidth || rect.width || 1)
      const past = Math.max(0, Math.min(rect.right - window.innerWidth, rect.width - 48))
      const next = Math.round(past / (scale || 1))
      setOffscreenRight(prev => (Math.abs(prev - next) < 4 ? prev : next))
    }
    // Measured when something that can move the panel happens: the main
    // canvas's camera, this panel's own size, the window. Nothing at rest.
    let frame: number | null = null
    const schedule = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => { frame = null; measure() })
    }
    measure()
    const mainEditor = typeof window === 'undefined' ? undefined
      : (window as Window & { __tldraw_editor__?: { store?: { listen: (fn: () => void, filter: { scope: 'session'; source: 'all' }) => () => void } } }).__tldraw_editor__
    const unlisten = mainEditor?.store?.listen(schedule, { scope: 'session', source: 'all' })
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    if (containerRef.current) resize?.observe(containerRef.current)
    window.addEventListener('resize', schedule)
    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
      unlisten?.()
      resize?.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [])

  useEffect(() => {
    lastReaderKeyRef.current = null; lastReaderPartsRef.current = null
    if (motion !== 'follow' && cmViewRef.current) noteEditorLines(cmViewRef.current)
    if (motion === 'follow') setDeckAnchor(null)
  }, [motion])

  useEffect(() => {
    sourceDrivenPositionRef.current = null
    sourceScrollUntilRef.current = 0
    return () => {
      if (sourceScrollRafRef.current !== null) cancelAnimationFrame(sourceScrollRafRef.current)
    }
  }, [doc?.projectName, file, activeDocumentVersion])

  useEffect(() => {
    if (!doc?.projectName) return
    let cancelled = false
    async function resolveFile() {
      if (shape.props.file) {
        setFile(normalizeFile(shape.props.file))
        return
      }
      try {
        const res = await fetch(projectApiPath(doc!.projectName, ''))
        if (!res.ok) throw new Error(`project ${res.status}`)
        const info = await res.json()
        projectInfoRef.current = info
        // The paper the last build made, else the project's first declared root.
        const nextFile = normalizeFile(info?.targets?.[0]?.mainFile || firstDeclaredRootPath(info) || 'main.tex')
        if (cancelled) return
        setFile(nextFile)
        setTrackedAnchor(prev => ({ ...prev, file: nextFile }))
        editor.updateShape({
          id: shape.id,
          type: 'fleet-source-editor' as any,
          props: { file: nextFile, title: nextFile },
        })
      } catch {
        if (!cancelled) {
          setFile('main.tex')
          setTrackedAnchor(prev => ({ ...prev, file: 'main.tex' }))
        }
      }
    }
    resolveFile()
    return () => { cancelled = true }
  }, [doc?.projectName, editor, shape.id, shape.props.file])

  useEffect(() => {
    if (!doc?.projectName) return
    let cancelled = false
    async function loadProjectConflictState() {
      try {
        const res = await fetch(projectApiPath(doc!.projectName, ''))
        if (!res.ok) throw new Error(`project ${res.status}`)
        const info = await res.json()
        projectInfoRef.current = info
        if (cancelled) return
        const files = Array.isArray(info?.sourceSyncConflicts)
          ? info.sourceSyncConflicts.map((conflict: any) => conflict?.file).filter(Boolean).map(normalizeFile)
          : []
        setServerConflictFiles(files)
        setServerConflictRows(Array.isArray(info?.sourceSyncConflicts) ? info.sourceSyncConflicts : [])
        setHeldConflictFile((held) => {
          const normalizedCurrent = normalizeFile(file)
          if (files.includes(normalizedCurrent)) return normalizedCurrent
          return held
        })
      } catch {
        if (!cancelled) setServerConflictFiles([])
      }
    }
    void loadProjectConflictState()
    const interval = window.setInterval(loadProjectConflictState, 5000)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [doc?.projectName, file])

  useEffect(() => {
    if (!doc?.projectName) return
    let cancelled = false
    let lookup: LookupData | null = null
    void loadProjectLookup(doc.projectName).then((data) => {
      lookup = data
      lookupRef.current = data
      if (!cancelled) scheduler.onFrameChange()
    })
    const currentMainEditor = () =>
      (typeof window !== 'undefined' && (window as Window & { __tldraw_editor__?: typeof editor }).__tldraw_editor__) || editor
    const track = () => {
      if (cancelled) return
      const mainEditor = (typeof window !== 'undefined' && (window as any).__tldraw_editor__) || editor
      const readerKey = readerPositionKey(mainEditor)
      // Nothing changed, or only a rebuild, a re-measure, an edit arriving.
      if (readerKey === lastReaderKeyRef.current) return
      // What changed, and whose it was: a camera the app set (a deck holding
      // its slide still) or fragments a slide hover stepped are the app's;
      // anything else is the reader's, even in the same tick.
      const camera = mainEditor.getCamera?.()
      const parts = { camera: camera ? cameraKeyOf(camera) : '', fragments: deckFragmentsByShape(mainEditor) }
      const seen = lastReaderPartsRef.current
      const readerMoved = !seen
        || (parts.camera !== seen.camera && !(camera && cameraIsAppMade(mainEditor, camera)))
        || [...parts.fragments].some(([id, key]) => seen.fragments.get(id) !== key)
      if (!readerMoved) {
        lastReaderKeyRef.current = readerKey
        lastReaderPartsRef.current = parts
        return
      }
      const noteSeen = () => { lastReaderKeyRef.current = readerKey; lastReaderPartsRef.current = parts }
      if (motionRef.current !== 'follow') {
        // Nothing moves; just note where the deck is, for the cue to rejoin.
        const at = htmlSourceAnchorForViewport(mainEditor) || sourceAnchorForViewport(mainEditor, lookup)
        noteSeen()
        setDeckAnchor(at?.anchored
          ? { file: normalizeFile(at.file), line: at.line, title: placeTitleForSourceLine(at.file, at.line, fullSourceRef.current) }
          : null)
        return
      }
      // While the person types, their place in the editor is theirs. Whatever
      // the deck did meanwhile is absorbed, not replayed when they stop.
      if (reviewRef.current || cmViewRef.current?.hasFocus || secondaryCmViewRef.current?.hasFocus || statusRef.current === 'dirty' || statusRef.current === 'syncing'
        || Date.now() < sourceScrollUntilRef.current) {
        noteSeen()
        return
      }
      if (sourceDrivenPositionRef.current === readerKey) return
      sourceDrivenPositionRef.current = null
      const next = sourceAnchorForViewport(mainEditor, lookup) || htmlSourceAnchorForViewport(mainEditor)
      if (!next) return
      noteSeen()
      setSourceSplit(next.source === 'synctex' && next.anchored ? sourceSplitForAnchor(lookup, next) : null)
      setTrackedAnchor(prev => {
        const nextLine = next.anchored ? next.line : null
        const resolved = { file: next.file, line: nextLine, source: next.source, anchored: next.anchored,
          shapeId: 'shapeId' in next ? next.shapeId : undefined }
        const threshold = next.source === 'html-page' ? 1 : SOURCE_TRACK_LINE_THRESHOLD
        if (shouldReuseTrackedSourceAnchor(prev, resolved, threshold)) return prev
        return { ...resolved, page: next.page }
      })
    }
    const scheduler = createSourceCameraTrackScheduler({
      getCameraKey: () => {
        const camera = currentMainEditor()?.getCamera?.()
        return camera ? cameraKeyOf(camera) : ''
      },
      isAppCameraMove: () => {
        const mainEditor = currentMainEditor()
        const camera = mainEditor?.getCamera?.()
        return !!(camera && cameraIsAppMade(mainEditor, camera))
      },
      getSeenParts: () => (lastReaderKeyRef.current !== null ? lastReaderPartsRef.current : null),
      noteAppCameraMove: (cameraKey, fragments) => {
        lastReaderPartsRef.current = { camera: cameraKey, fragments }
        lastReaderKeyRef.current = readerPositionKey(currentMainEditor())
      },
      runTrack: track,
    })
    // Camera changes already arrive through the store. Fragment steps and
    // loaded HTML anchors arrive from the registered document frame itself.
    const onFrameChange = (event: MessageEvent) => {
      if (!['tlda-fragment-state', 'tlda-slide-ready', 'tlda-headings', 'tlda-deck-extent'].includes(event.data?.type)) return
      const frame = htmlIframeElements.get(event.data?.shapeId)
      if (!frame?.contentWindow || event.source !== frame.contentWindow) return
      scheduler.onFrameChange()
    }
    window.addEventListener('message', onFrameChange)
    const unsubscribe = currentMainEditor()?.store?.listen?.(() => scheduler.onStoreChange(), { source: 'all', scope: 'all' }) || undefined
    const raf = window.requestAnimationFrame(track)
    return () => {
      cancelled = true
      scheduler.dispose()
      window.removeEventListener('message', onFrameChange)
      window.cancelAnimationFrame(raf)
      if (typeof unsubscribe === 'function') unsubscribe()
    }
  }, [doc?.projectName, editor])

  useEffect(() => {
    return () => {
      if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
    }
  }, [])

  const loadSourceFiles = async () => {
    if (!doc?.projectName) return []
    if (sourceFilesRef.current) return sourceFilesRef.current
    if (!sourceFilesPromiseRef.current) {
      sourceFilesPromiseRef.current = fetch(projectApiPath(doc.projectName, '/files'))
        .then(async (res) => {
          if (!res.ok) throw new Error(`files ${res.status}`)
          const payload = await res.json()
          const files = Array.isArray(payload?.files) ? payload.files.map(normalizeFile) : []
          sourceFilesRef.current = files
          return files
        })
        .catch(() => {
          sourceFilesRef.current = []
          return []
        })
    }
    return sourceFilesPromiseRef.current
  }

  const resolveSourceFilePath = async (sourceFile: string) => {
    const normalized = normalizeFile(sourceFile)
    // Document roots and include anchors already supply project-relative paths.
    // Do not block opening one on the whole project's document inventory.
    if (normalized.includes('/')) return normalized
    const files = doc?.projectName ? await acceptedSourcePaths(doc.projectName) : []
    if (files.includes(normalized)) return normalized
    const base = basename(normalized)
    const matches = files.filter(candidate => basename(candidate) === base)
    return matches.length === 1 ? matches[0] : normalized
  }

  const writeSourceFile = async (sourceFile: string, nextFullText: string, expectedRevision: string | null, resolveHeld?: 'accepted' | 'held') => {
    if (!doc?.projectName || !sourceFile) return null
    const sourcePath = await resolveSourceFilePath(sourceFile)
    if (!projectInfoRef.current) {
      const infoRes = await fetch(projectApiPath(doc.projectName, ''))
      if (infoRes.ok) projectInfoRef.current = await infoRes.json()
    }
    const manifestPaths = [...await loadSourceFiles(), sourcePath]
    const projectInfo = projectInfoRef.current || {}
    const sourceManifest = normalizeSourceManifest(manifestPaths, {
      ...projectInfo,
      referencedRoots: referencedRootsFromPaths(projectInfo.referencedSourcePaths, manifestPaths),
    })
    // The JSON accept carrier. A browser has no repository and no git objects,
    // so it cannot propose a bundle — it hands over the bytes and the server
    // writes the blob. Only the changed file travels: every other path in the
    // manifest is carried forward by reference from the current revision, which
    // is what keeps an edit's payload the size of the edit.
    const res = await fetch(projectApiPath(doc.projectName, '/source-room/files'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: [{ path: sourcePath, content: nextFullText }],
        sourceManifest,
        editedBy: browserEditedBy(),
        expectedRevision,
        ...(resolveHeld ? { resolveHeld } : {}),
      }),
    })
    const payload = await res.json().catch(() => ({}))
    if (!res.ok || payload?.ok === false) {
      // A stale-base rejection already carries a real three-way merge for every
      // file — the server ran `git merge-file -p`. Hand this file's conflicted
      // text back so the editor can put the markers in front of the person
      // instead of showing them "Sync failed".
      const merged = conflictedTextFor(payload, sourcePath)
      if (merged !== null) {
        const conflict = new Error('Conflict — resolve the markers, then it syncs') as Error & {
          conflictText?: string
          sourceRevision?: string
        }
        conflict.conflictText = merged
        // The head we were refused against, which becomes this editor's
        // `expectedRevision` for the resolved write. The carrier returns it at
        // the top level; the old route nested it under `authority`. Read the
        // wrong one and it is `undefined`, the editor keeps the stale revision
        // it already had, and the resolved write is refused for the same reason
        // as the first — a conflict a person cannot get out of by resolving it.
        conflict.sourceRevision = payload?.currentRevision
        throw conflict
      }
      throw new Error(payload?.error || `sync ${res.status}`)
    }
    return payload
  }

  const trackedAnchorStatusText = (sourceWindow: { targetLine: number }) => {
    const anchor = trackedAnchorRef.current
    if (normalizeFile(anchor.file) !== normalizeFile(file)) return lineStatusText(file, sourceWindow)
    if (!anchor.anchored || anchor.line == null) return 'Unanchored'
    const pageText = anchor.page ? ` p${anchor.page}` : ''
    return `${lineStatusText(file, sourceWindow)}${pageText}`
  }

  const writeSource = async (nextFullText: string, seq: number, resolveHeld?: 'held') => {
    if (!doc?.projectName || !file) return
    // A reopened room initializes this ref from its retained draft, which can
    // still be held. An explicit conflict choice must reach the pinned write.
    if (nextFullText === savedTextRef.current && !conflictFiles.includes(normalizeFile(file))) {
      setStatus('ready')
      setStatusText(trackedAnchorStatusText(sourceWindowRef.current))
      return
    }
    setStatus('syncing')
    setStatusText('Syncing...')
    try {
      const payload = await writeSourceFile(file, nextFullText, loadedSourceRevisionRef.current, resolveHeld)
      if (seq !== saveSeqRef.current) return
      // Keeping held text also brings in what changed elsewhere in the file, and
      // the room can have shown it here already.
      if (resolveHeld && cmViewRef.current) nextFullText = cmViewRef.current.state.doc.toString()
      // The write landed, so whatever this editor was holding is resolved.
      setHeldConflictFile((held) => (held === normalizeFile(file) ? null : held))
      conflictRawTextRef.current = ''
      setConflictRaw((raw) => ({ ...raw, text: '' }))
      savedTextRef.current = nextFullText
      fullSourceRef.current = nextFullText
      if (typeof payload?.sourceRevision === 'string') loadedSourceRevisionRef.current = payload.sourceRevision
      setSourceHasConflictMarkers(hasConflictMarkers(nextFullText))
      sourceWindowRef.current = sourceWindowForText(nextFullText, sourceWindowRef.current.targetLine)
      setStatus('synced')
      // This said 'Synced; build queued' when `postAcceptEffects` named a build,
      // and it could not since `ef85eceb7` "Delete parallel server source
      // authority" (2026-08-20) removed the route that returned the field. Two
      // consumers, no producer — so the condition was always false and the
      // person editing was told 'Synced' whether or not a build followed.
      //
      // Its own comment predicted this exactly, which is why it is deleted
      // rather than left: a branch that cannot be true reads as a thing that
      // reports, and the next person to wonder whether their save built will
      // trust it the way three of us trusted the CLI's equivalent.
      setStatusText('Synced')
    } catch (err: any) {
      // The sequence guard decides whether this response may touch the BUFFER.
      // It must not decide whether the person is told the save failed.
      //
      // It used to be one `return` covering both, so typing a single character
      // while a save was in flight discarded the server's refusal along with the
      // rest of the response — and nothing then updated the status, which had
      // been set to 'Syncing...' on the way out and stayed there. The write did
      // not land, and the editor said it was syncing. You close the tab believing
      // your writing went up.
      //
      // Not being told what changed costs a stale read, which you find out about.
      // Not being told you were REFUSED costs the writing.
      const superseded = seq !== saveSeqRef.current
      // A conflict is not an error to report — it is work to do. Put the merged
      // text with its git markers into the buffer; that lights the resolve UI
      // that already exists, and the write stays held until it is resolved.
      if (typeof err?.conflictText === 'string') {
        // Superseded: say so, and do not load the merge. The person has typed
        // since, and replacing their buffer with the server's three-way merge
        // would take those keystrokes away — which is the one thing worse than
        // the silence being fixed here. The next save carries the conflict again.
        if (superseded) {
          setStatus('dirty')
          setStatusText('Not saved — this file changed elsewhere')
          return
        }
        if (typeof err?.sourceRevision === 'string') loadedSourceRevisionRef.current = err.sourceRevision
        setConflictRevision(typeof err?.sourceRevision === 'string' ? err.sourceRevision : null)
        loadConflictIntoEditor(err.conflictText)
        setStatus('dirty')
        setStatusText('Conflict — resolve the markers, then it syncs')
        return
      }
      setStatus('error')
      setStatusText(err?.message || 'Sync failed')
    }
  }

  // Replace the buffer with the server's three-way merge. Not an edit of the
  // person's text: their side is inside the markers, and resolving is how they
  // get it back. `conflictFiles` is what stops the next write from firing.
  const loadConflictIntoEditor = (conflictText: string) => {
    fullSourceRef.current = conflictText
    conflictRawTextRef.current = conflictText
    setConflictRaw((raw) => ({ ...raw, text: conflictText }))
    setSourceHasConflictMarkers(true)
    const conflictFile = normalizeFile(file)
    // The CodeMirror dispatch below runs its update listener synchronously,
    // before React commits heldConflictFile. Put the same fact in the listener's
    // ref first so conflict text cannot be queued as an ordinary save.
    if (!conflictFilesRef.current.includes(conflictFile)) {
      conflictFilesRef.current = [...conflictFilesRef.current, conflictFile]
    }
    setHeldConflictFile(conflictFile)
    const view = cmViewRef.current
    if (!view) return
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: conflictText } })
  }

  // Writes are checkpoints, not a stream. Typing arms the idle boundary; the
  // click-out and leave-insert-mode boundaries flush it immediately.
  const showSourceRoomDisconnected = () => {
    setSourceConnectionNotice(`Not connected — new edits remain in this editor until it reconnects. ${sourceRoomDisconnectReasonRef.current}. ${sourceRoomReconnectRef.current}`.trim())
  }
  const flushSourceRoom = () => {
    const room = sourceRoomSocketRef.current
    if (!room?.send(JSON.stringify({ type: 'flush' }))) {
      if (room) room.flushOwed = true
      showSourceRoomDisconnected()
      return
    }
    room.flushOwed = false
    setStatus('syncing')
    setStatusText('Syncing...')
  }
  const queueWrite = () => {
    saveSeqRef.current += 1
    if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
    const pause = saveTriggerRef.current === 'pause'
    if (statusRef.current !== 'dirty') setStatus('dirty')
    const message = pause ? 'Sync pending...' : 'Not sent for a build yet'
    if (statusTextRef.current !== message) setStatusText(message)
    if (sourceRoomSocketRef.current?.readyState !== WebSocket.OPEN) showSourceRoomDisconnected()
    // Without the pause trigger the write waits, armed, for a boundary.
    writeTimerRef.current = pause
      ? window.setTimeout(() => {
          writeTimerRef.current = null
          flushSourceRoom()
        }, idleWriteMs())
      : HELD_WRITE
  }
  queueWriteRef.current = queueWrite

  // A boundary was reached — commit now instead of waiting out the idle timer.
  const flushWrite = () => {
    if (!writeTimerRef.current) return
    window.clearTimeout(writeTimerRef.current)
    writeTimerRef.current = null
    const text = fullSourceRef.current
    if (text === undefined) return
    saveSeqRef.current += 1
    flushSourceRoom()
  }
  flushWriteRef.current = flushWrite

  const runEditorUndoRedo = (view: EditorView, redoRequested: boolean) => {
    const cm = useVim ? getCM(view) : null
    if (cm && !cm.state.vim?.insertMode) {
      vimUndoRedo((key) => Vim.handleKey(cm, key, 'user'), redoRequested)
      const currentText = view.state.doc.toString()
      fullSourceRef.current = currentText
      setSourceHasConflictMarkers(hasConflictMarkers(currentText))
      return true
    }

    const didRun = redoRequested ? redo(view) : undo(view)
    if (!didRun) return false
    const currentText = view.state.doc.toString()
    fullSourceRef.current = currentText
    setSourceHasConflictMarkers(hasConflictMarkers(currentText))
    return true
  }

  // A fold is the app changing the layout, not the reader scrolling: close
  // the wheel window and drop any queued follow, so nothing the fold scrolls
  // is followed. The reader's next wheel opens the window again.
  const cancelFollowForFold = () => {
    sourceScrollUntilRef.current = 0
    if (sourceScrollRafRef.current !== null) {
      cancelAnimationFrame(sourceScrollRafRef.current)
      sourceScrollRafRef.current = null
    }
  }

  useEffect(() => {
    if (!doc?.projectName || !cmHostRef.current || !file) return
    let cancelled = false
    let roomSocket: typeof sourceRoomSocketRef.current = null
    let roomDoc: Y.Doc | null = null
    let stopReview: (() => void) | undefined

    async function loadSource() {
      sourceLoadGenerationRef.current += 1
      setChoosingIncoming(false)
      if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
      writeTimerRef.current = null
      setStatus('loading')
      setStatusText(`Loading ${file}...`)
      setSourceConnectionNotice('')
      try {
        const sourcePath = await resolveSourceFilePath(file)
        if (cancelled || !cmHostRef.current) return
        if (activeDocumentVersion && !activeDocumentVersion.writable) {
          const query = `?revision=${encodeURIComponent(activeDocumentVersion.commit)}`
          const response = await fetch(projectApiPath(doc!.projectName, `/source/${encodeURIComponent(sourcePath)}${query}`))
          if (!response.ok) throw new Error(`source ${response.status}`)
          const text = await response.text()
          if (cancelled || !cmHostRef.current) return

          cmKeydownCleanupRef.current?.()
          cmKeydownCleanupRef.current = null
          cmPanelCleanupRef.current?.()
          cmPanelCleanupRef.current = null
          cmViewRef.current?.destroy()
          fullSourceRef.current = text
          savedTextRef.current = text
          setPreviewSourceText(text)
          loadedSourceRevisionRef.current = response.headers.get('X-TLDA-Source-Revision')
          const initialAnchorLine = normalizeFile(trackedAnchorRef.current.file) === normalizeFile(file)
            ? trackedAnchorRef.current.line
            : null
          const sourceWindow = sourceWindowForText(text, Math.max(1, Number(initialAnchorLine || shape.props.line || 1)))
          sourceWindowRef.current = sourceWindow
          const view = new EditorView({
            parent: cmHostRef.current,
            state: EditorState.create({
              doc: text,
              extensions: [
                lineNumbers(),
                readingCompartment.current.of([]),
                ...sourceLanguageFor(file),
                quartoLockExtension({
                  enabled: () => /\.qmd$/i.test(fileRef.current),
                  onLockedRefusal: msg => showLockNotice(msg),
                }),
                EditorState.readOnly.of(true),
                EditorView.editable.of(false),
                EditorView.lineWrapping,
                sourceEditorTheme,
                foldStillness(cancelFollowForFold),
              ],
            }),
          })
          cmViewRef.current = view
          foldChunksOnOpen(view, file)
          restoreOutline(view, file)
          setVimModeState('')
          setStatus('ready')
          setStatusText(`${documentVersionLabel(activeDocumentVersion)} · view only`)
          const targetLine = Math.max(1, Math.min(sourceWindow.targetLine, view.state.doc.lines))
          const line = view.state.doc.line(targetLine)
          view.dispatch({
            selection: { anchor: line.from },
            effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
          })
          return
        }
        const ydoc = new Y.Doc()
        const ytext = ydoc.getText('source')
        roomDoc = ydoc
        roomTextRef.current = ytext
        let synced = false
        let initialized = false
        let initialBlocked = false
        let serverSnapshot = Y.createSnapshot(Y.createDeleteSet(), new Map())
        let replayEditor: string | null | undefined
        let typed: ReturnType<typeof typedApproval> | null = null
        const settleReplayEditor = () => {
          // Pending Yjs data is outside the integrated state vector.
          if (ydoc.store.pendingStructs || ydoc.store.pendingDs) replayEditor = null
          else if (Y.equalSnapshots(serverSnapshot, Y.snapshot(ydoc))) replayEditor = undefined
        }
        const handleRoomMessage = (event: MessageEvent) => {
          let message: any
          try { message = JSON.parse(String(event.data)) } catch { return }
          if (message?.type === 'error' && typeof message.message === 'string') {
            setStatus('error')
            setStatusText(message.message)
          } else if (message?.type === 'update' && typeof message.update === 'string') {
            const update = base64ToUint8(message.update)
            // The room broadcasts its integrated transactions, including
            // echoes of this editor's updates. Keep their clocks and deletes.
            serverSnapshot = withDelivered(serverSnapshot, update)
            sourceRoomRemoteUpdateRef.current = true
            try {
              Y.applyUpdate(ydoc, update, 'source-room')
            } finally {
              sourceRoomRemoteUpdateRef.current = false
            }
          } else if (message?.type === 'status') {
            if (typeof message.sourceRevision === 'string') loadedSourceRevisionRef.current = message.sourceRevision
            if (message.status === 'synced' && message.sourceRevision) setCheckedRevision(message.sourceRevision)
            if ((message.status === 'synced' || message.status === 'queued') && message.sourceRevision && cmViewRef.current) typed?.saved(message.sourceRevision, cmViewRef.current.state.doc)
            if (message.status === 'synced' || message.status === 'queued') {
              initialBlocked = false
              savedTextRef.current = ytext.toString()
              setHeldConflictFile((held) => (held === normalizeFile(file) ? null : held))
              setServerConflictFiles((prev) => prev.filter((candidate) => candidate !== normalizeFile(file)))
              // An armed write is text the room has not been sent; the room
              // announcing what it holds does not acknowledge it.
              if (writeTimerRef.current) {
                buildQueuedRef.current = Boolean(message.building || message.status === 'queued')
                setStatus('dirty')
                setStatusText(saveTriggerRef.current === 'pause' ? 'Sync pending...' : 'Not sent for a build yet')
              } else {
                buildQueuedRef.current = Boolean(message.building || message.status === 'queued')
                setStatus('synced')
                setStatusText(message.building || message.status === 'queued' ? 'Synced; build queued' : 'Synced')
                if (doc?.projectName) recoverySnapshotStore.clearSourceEditorDraft(doc.projectName, file)
              }
            } else if (message.status === 'conflict') {
              buildQueuedRef.current = false
              // MARK THE FILE. The room is holding this edit because the
              // accepted source changed the same lines, and the document
              // deliberately does NOT carry conflict markers any more -- so the
              // old text, which told the person to resolve markers that are not
              // there, would have been an instruction to do the impossible.
              initialBlocked = true
              setHeldConflictFile(normalizeFile(typeof message.file === 'string' ? message.file : file))
              setConflictHeldTick((n) => n + 1)
              setChoiceKeepsBoth(message.choiceKeepsBoth === true)
              setStatus('dirty')
              setStatusText('Held — someone else changed the same lines. Your text is safe here.')
            } else if (message.status === 'waiting') {
              // Another write to this file is on its way in; the room holds this
              // text until it lands, then merges or reports the conflict.
              setStatus('dirty')
              setStatusText(`Not published yet — ${typeof message.error === 'string' ? message.error : 'waiting for another write to this file'}`)
            } else if (message.status === 'error') {
              buildQueuedRef.current = false
              const reason = typeof message.error === 'string' && message.error.trim() ? ` ${message.error.trim()}` : ''
              setStatus('error')
              setStatusText(`Not published — your text is saved here.${reason}`)
            }
          }
        }
        let resolveInitial: (revision: string | null) => void
        let rejectInitial: (error: Error) => void
        const initialSync = new Promise<string | null>((resolve, reject) => {
          resolveInitial = resolve
          rejectInitial = reject
        })
        const timeout = window.setTimeout(() => {
          if (!cancelled && !initialized) setStatusText(`Waiting for source room: ${file}...`)
        }, 10000)
        const disconnected = (reason: string) => {
          settleReplayEditor()
          synced = false
          sourceRoomDisconnectReasonRef.current = `${reason} at ${new Date().toLocaleTimeString()}`
        }
        // After reconnect.disconnected(): say when it tries next, from its own schedule.
        const reconnectScheduled = (wasOpen: boolean) => {
          const manager = reconnect as unknown as { state: string; lastAttemptStart: number | null; intendedDelay: number }
          const at = manager.state !== 'delay' ? null
            : (wasOpen || manager.lastAttemptStart === null ? Date.now() : manager.lastAttemptStart) + manager.intendedDelay
          sourceRoomReconnectRef.current = at === null || at <= Date.now() ? 'Attempting now.' : `Next attempt at ${new Date(at).toLocaleTimeString()}.`
          if (!cancelled) showSourceRoomDisconnected()
        }
        let cleanupDraftListeners: (() => void) | null = null
        // Reuse the browser's existing reconnect policy. The room protocol is
        // plain JSON, so it must not use the tldraw adapter's chunked framing.
        const socket = {
          _ws: null as WebSocket | null,
          flushOwed: false,
          get readyState() { return synced ? this._ws?.readyState ?? WebSocket.CLOSED : WebSocket.CONNECTING },
          send(data: string) {
            if (!synced || this._ws?.readyState !== WebSocket.OPEN) return false
            this._ws.send(data)
            return true
          },
          close() {
            cleanupDraftListeners?.()
            cleanupDraftListeners = null
            reconnect.close()
            window.clearTimeout(timeout)
            this._ws?.close()
            this._ws = null
            rejectInitial(new Error('Source room closed'))
          },
          _closeSocket() {
            const wasOpen = this._ws?.readyState === WebSocket.OPEN
            this._ws?.close()
            this._ws = null
            disconnected('Source connection interrupted')
            reconnect.disconnected()
            reconnectScheduled(wasOpen)
          },
          _setNewSocket(ws: WebSocket) {
            this._ws = ws
            synced = false
            let roomError: string | null = null
            let opened = false
            if (initialized && !cancelled) {
              sourceRoomReconnectRef.current = 'Attempting now.'
              showSourceRoomDisconnected()
            }
            ws.addEventListener('open', () => { opened = true; reconnect.connected() })
            ws.addEventListener('close', event => {
              if (cancelled || this._ws !== ws) return
              disconnected(`${roomError ? `${roomError}. ` : ''}Source socket closed (${event.code})${event.reason ? `: ${event.reason}` : ''}`)
              reconnect.disconnected()
              reconnectScheduled(opened)
            })
            ws.addEventListener('error', () => {
              if (cancelled || this._ws !== ws) return
              disconnected('Source connection failed')
              ws.close()
              reconnect.disconnected()
              reconnectScheduled(opened)
            })
            ws.addEventListener('message', event => {
              if (cancelled || this._ws !== ws) return
              let message: any
              try { message = JSON.parse(String(event.data)) } catch { return }
              if (message?.type === 'error' && typeof message.message === 'string') roomError = message.message
              if (message?.type === 'error' && !initialized) {
                window.clearTimeout(timeout)
                rejectInitial(new Error(typeof message.message === 'string' ? message.message : 'source room unavailable'))
                socket.close()
                return
              }
              if (message?.type !== 'sync' || typeof message.update !== 'string') {
                handleRoomMessage(event)
                return
              }
              window.clearTimeout(timeout)
              const update = base64ToUint8(message.update)
              const serverVector = Y.encodeStateVectorFromUpdate(update)
              const incoming = Y.createSnapshot(Y.decodeUpdate(update).ds, Y.decodeStateVector(serverVector))
              // After a rollback, replay can include edits from the old room
              // state as well as this tab's own unpublished updates.
              if (!sourceRoomSnapshotCovers(incoming, serverSnapshot)) replayEditor = null
              serverSnapshot = incoming
              sourceRoomRemoteUpdateRef.current = true
              try { Y.applyUpdate(ydoc, update, 'source-room') } finally {
                sourceRoomRemoteUpdateRef.current = false
              }
              synced = true
              setSourceConnectionNotice('')
              if (!initialized) {
                initialized = true
                if (message.blocked) {
                  initialBlocked = true
                  setHeldConflictFile(normalizeFile(file))
                }
                resolveInitial(typeof message.sourceRevision === 'string' ? message.sourceRevision : null)
              } else {
                // The same Y.Doc retains offline edits, including deletions.
                // Exchange its missing state after merging the room snapshot;
                // replacing the buffer here would lose local work and undo.
                settleReplayEditor()
                socket.send(JSON.stringify({ type: 'update', update: uint8ToBase64(Y.encodeStateAsUpdate(ydoc, serverVector)), editedBy: replayEditor ?? null }))
                // Reconnecting is not a request to build. Send only the flush
                // the person asked of this room while it was down; a send owed
                // to a file the editor has left went with that file's room.
                if (socket.flushOwed && sourceRoomSocketRef.current === socket) flushSourceRoom()
              }
            })
          },
        }
        const reconnect = new ReconnectManager(socket, () => sourceSyncPath(doc!.projectName, sourcePath))
        const unsubscribeRecovery = onBackendRecovered(() => {
          if (!cancelled) reconnect.maybeReconnected()
        })
        const persistEditorDraftNow = () => {
          if (!doc?.projectName) return
          const text = fullSourceRef.current
          if (typeof text !== 'string') return
          recoverySnapshotStore.saveSourceEditorDraft({
            project: doc.projectName,
            file,
            text,
            savedText: savedTextRef.current,
            undelivered: undeliveredEdits(ydoc, serverSnapshot),
            baseRevision: loadedSourceRevisionRef.current,
            selectionAnchor: cmViewRef.current?.state.selection.main.head ?? null,
          })
        }
        // Write boundary: closing, reloading or hiding the page commits, as
        // clicking out does. No blur comes first, so the last words stayed out
        // of the paper until somebody typed in the file again.
        const leavePage = () => {
          persistEditorDraftNow()
          if (sourceRoomSocketRef.current === socket && saveTriggerRef.current !== 'manual') flushWriteRef.current?.()
        }
        const onDraftVisibility = () => {
          if (document.visibilityState === 'hidden') leavePage()
        }
        document.addEventListener('visibilitychange', onDraftVisibility)
        window.addEventListener('pagehide', leavePage)
        cleanupDraftListeners = () => {
          unsubscribeRecovery()
          document.removeEventListener('visibilitychange', onDraftVisibility)
          window.removeEventListener('pagehide', leavePage)
        }
        roomSocket = socket
        sourceRoomSocketRef.current?.close()
        sourceRoomSocketRef.current = socket
        ydoc.on('update', (update: Uint8Array, origin: unknown) => {
          if (origin === 'source-room') return
          const editedBy = origin === 'recovery-draft' ? null : browserEditedBy() || null
          // The batch retains a name only when its edits agree on the login.
          if (replayEditor === undefined) replayEditor = editedBy
          else if (replayEditor !== editedBy) replayEditor = null
          if (!socket.send(JSON.stringify({ type: 'update', update: uint8ToBase64(update), editedBy }))) showSourceRoomDisconnected()
        })
        const sourceRevision = await initialSync
        const retainedDraft = doc?.projectName ? recoverySnapshotStore.getSourceEditorDraft(doc.projectName, file) : null
        let restored = !!retainedDraft?.undelivered && restoreUndelivered(ydoc, retainedDraft.undelivered)
        if (
          retainedDraft
          && !retainedDraft.undelivered
          && retainedDraft.text !== ytext.toString()
          && retainedDraft.savedText === ytext.toString()
          && (!retainedDraft.baseRevision || !sourceRevision || retainedDraft.baseRevision === sourceRevision)
        ) {
          ydoc.transact(() => {
            ytext.delete(0, ytext.length)
            ytext.insert(0, retainedDraft.text)
          }, 'recovery-draft')
          restored = true
        }
        const text = ytext.toString()
        if (cancelled || !cmHostRef.current) {
          socket.close()
          ydoc.destroy()
          return
        }
	
	        cmKeydownCleanupRef.current?.()
	        cmKeydownCleanupRef.current = null
	        cmPanelCleanupRef.current?.()
	        cmPanelCleanupRef.current = null
	        cmViewRef.current?.destroy()
        const mergeDocs = conflictMergeDocs(text, conflictSideRef.current)
        const editorText = mergeDocs?.currentText ?? text
        conflictRawTextRef.current = mergeDocs ? text : ''
        setConflictMergeActive(!!mergeDocs)
        setConflictRaw({ text: mergeDocs ? text : '', side: conflictSideRef.current })
        setConflictDocText(editorText)
        const initialAnchorLine = normalizeFile(trackedAnchorRef.current.file) === normalizeFile(file)
          ? trackedAnchorRef.current.line
          : null
        const sourceWindow = sourceWindowForText(editorText, Math.max(1, Number(initialAnchorLine || shape.props.line || 1)))
        fullSourceRef.current = editorText
        setPreviewSourceText(editorText)
        sourceWindowRef.current = sourceWindow
        savedTextRef.current = text
        loadedSourceRevisionRef.current = sourceRevision
        let currentHasConflictMarkers = hasConflictMarkers(editorText)
        setSourceHasConflictMarkers(currentHasConflictMarkers)
        const afterInput = { timer: null as ReturnType<typeof setTimeout> | null, lines: false, laser: false, outline: false, cursorTick: undefined as number | undefined }
        if (!mergeDocs && doc?.projectName) typed = typedApproval({
          isRemote: () => sourceRoomRemoteUpdateRef.current,
          ...ribbonForTyping(doc.projectName, normalizeFile(file)),
        })
        const startState = EditorState.create({
          doc: editorText,
          extensions: [
            ...(typed ? [typed.extension] : []),
            sourceEditorHistoryKeymap,
            Prec.highest(keymap.of([{ key: 'Mod-s', run: () => { flushWriteRef.current?.(); return true }, preventDefault: true }])),
            incomingEditabilityRef.current.of([]),
            ...(useVim ? [vim(), vimEscapeBeforeCompletion(leaveVimModeWithEscape)] : []),
            lineNumbers(),
            readingCompartment.current.of([]),
            quartoLockExtension({
              enabled: () => /\.qmd$/i.test(fileRef.current),
              isRemoteSync: () => sourceRoomRemoteUpdateRef.current,
              onLockedRefusal: msg => showLockNotice(msg),
            }),
            history({ minDepth: 10000 }),
            remoteEditsStayOutOfHistory(() => sourceRoomRemoteUpdateRef.current),
            ...sourceLanguageFor(file),
            yCollab(ytext, null),
            slidePeek(() => fileRef.current, () => doc?.projectName ?? null),
            sourcePointer,
            sourceReview,
            EditorView.updateListener.of(update => {
              if (update.docChanged || update.transactions.some(tr =>
                tr.effects.some(e => e.is(reviewing) || e.is(proseResults) || e.is(prosePaperRows) || e.is(dismissProse)))) {
                const rows = paperSuggestions(update.state)
                if (rows.length || paper.get().length) paper.set(rows)
              }
              if (update.selectionSet || (update.docChanged && !sourceRoomRemoteUpdateRef.current)) {
                linkedReview.current?.cancel()
              }
              if (update.selectionSet || update.transactions.some(tr =>
                tr.effects.some(e => e.is(reviewing) || e.is(reviewTarget)))) setUnmatched('')
              if (update.selectionSet || update.docChanged || update.transactions.some(tr =>
                tr.effects.some(e => e.is(reviewing) || e.is(reviewMarks) || e.is(reviewTarget) ||
                  e.is(proseResults) || e.is(dismissProse)))) {
                const next = reviewFeedback(update.state)
                setFeedback(prev => prev?.position === next?.position && prev?.total === next?.total &&
                  prev?.note === next?.note && prev?.reason === next?.reason ? prev : next)
              }
            }),
            conflictRegionMarks(() => conflictLinesRef.current),
            ...(mergeDocs
              ? [unifiedMergeView({
                  original: mergeDocs.originalText,
                  mergeControls: false,
                  gutter: true,
                  allowInlineDiffs: true,
                  syntaxHighlightDeletions: false,
                  diffConfig: { scanLimit: 1000, timeout: 100 },
                })]
              : []),
            EditorView.lineWrapping,
            sourceEditorTheme,
            foldStillness(cancelFollowForFold),
	            EditorView.updateListener.of((update) => {
	              // The editor's place for the rest of the app -- the visible
	              // line band, the cursor laser on the document, the span
	              // "Extract to outline" would take -- is read once keys pause,
	              // never inside the keystroke: CodeMirror owns the key.
	              const lines = (update.viewportChanged || update.selectionSet || update.docChanged) && motionRef.current !== 'follow'
	              if (lines) afterInput.lines = true
	              if (update.selectionSet) afterInput.laser = true
	              if (update.selectionSet || update.docChanged) {
	                afterInput.outline = true
	                afterInput.cursorTick = nextColumnSyncTick()
	              }
	              if (afterInput.lines || afterInput.laser || afterInput.outline) {
	                if (afterInput.timer) clearTimeout(afterInput.timer)
	                const view = update.view
	                afterInput.timer = setTimeout(() => {
	                  afterInput.timer = null
	                  const read = () => {
	                    const { lines, laser, outline, cursorTick } = afterInput
	                    afterInput.lines = afterInput.laser = afterInput.outline = false
	                    afterInput.cursorTick = undefined
	                    if (lines) noteEditorLines(view)
	                    if (laser) updateCursorLaserFromView(view)
	                    if (outline) {
	                      setOutlineSelection(selectionOutlineSpan(view.state, fileRef.current))
	                      setOutlineExtractError('')
	                      publishCursorToColumnSync(view, true, cursorTick)
	                    }
	                  }
	                  if (typeof requestIdleCallback === 'function') requestIdleCallback(read, { timeout: AFTER_INPUT_IDLE_TIMEOUT_MS })
	                  else read()
	                }, AFTER_INPUT_MS)
	              }
	              if (update.selectionSet && !voiceApplyingRef.current && voiceSessionRef.current?.view === update.view) {
	                voiceSessionRef.current = { view: update.view }
	                notifyAccumulatorCursorMoved()
	              }
	              if (!update.docChanged) return
	              const currentText = update.state.doc.toString()
	              fullSourceRef.current = currentText
	              if (doc?.projectName) {
	                recoverySnapshotStore.saveSourceEditorDraft({
	                  project: doc.projectName,
	                  file,
	                  text: currentText,
	                  savedText: savedTextRef.current,
	                  undelivered: socket.readyState === WebSocket.OPEN ? null : undeliveredEdits(ydoc, serverSnapshot),
	                  baseRevision: loadedSourceRevisionRef.current,
	                  selectionAnchor: update.state.selection.main.head,
	                })
	              }
	              if (qmdFaceRef.current === 'preview') setPreviewSourceText(currentText)
              if (conflictFilesRef.current.includes(normalizeFile(file))) setConflictDocText(currentText)
              currentHasConflictMarkers = conflictMarkersAfterChanges(currentHasConflictMarkers, update.changes, update.state.doc)
              setSourceHasConflictMarkers(currentHasConflictMarkers)
              if (sourceRoomRemoteUpdateRef.current) {
                if (!currentHasConflictMarkers) savedTextRef.current = currentText
                setStatus(currentHasConflictMarkers ? 'dirty' : 'ready')
                setStatusText(currentHasConflictMarkers ? 'Resolve conflict markers' : trackedAnchorStatusText(sourceWindowRef.current))
                return
              }
	              // An armed write stays armed. `savedTextRef` is what the room last
	              // announced, and a room holding unsent text announces it as
	              // `queued` too, so matching it does not show the text was sent.
	              if (currentText === savedTextRef.current) {
	                if (writeTimerRef.current) {
	                  setStatus('dirty')
	                  setStatusText(saveTriggerRef.current === 'pause' ? 'Sync pending...' : 'Not sent for a build yet')
	                } else {
	                  setStatus('ready')
	                  setStatusText(trackedAnchorStatusText(sourceWindowRef.current))
	                }
	                return
	              }
              if (conflictFilesRef.current.includes(normalizeFile(file))) {
                if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
                writeTimerRef.current = null
                setStatus('dirty')
                setStatusText(currentHasConflictMarkers ? 'Resolve conflict markers' : 'Ready to resolve')
                return
              }
              queueWrite()
            }),
            keymap.of([...defaultKeymap, ...historyKeymap]),
          ],
        })
        const view = new EditorView({ state: startState, parent: cmHostRef.current })
        const main = (window as Window & { __tldraw_editor__?: typeof editor }).__tldraw_editor__ || editor
        const highlighter = main.getShapeUtil<HighlightShapeUtil>('highlight')
        stopReview = trackReviewMarks(main, view, doc!.projectName, sourcePath,
          shape => getDisplayValues(highlighter, shape).strokeColor,
          currentDocumentInfo?.name === doc!.projectName ? currentDocumentInfo.formerNames : undefined)
        if (reviewRef.current) view.dispatch({ effects: reviewing.of(true) })
        foldChunksOnOpen(view, file)
        restoreOutline(view, file)
        const handleNativeKeydown = (event: KeyboardEvent) => {
          const key = String(event.key || '').toLowerCase()
          const mod = event.metaKey || event.ctrlKey
          if (!mod || event.altKey || (key !== 'z' && key !== 'y')) return
          event.preventDefault()
          event.stopPropagation()
          runEditorUndoRedo(view, key === 'y' || event.shiftKey)
        }
        view.dom.addEventListener('keydown', handleNativeKeydown, { capture: true })
        const handleVoiceFocus = () => {
          activateVoiceEditor(view)
          publishCursorToColumnSync(view, false)
        }
        view.dom.addEventListener('focusin', handleVoiceFocus)
        // Write boundary: clicking out commits. `focusout` fires for moves
        // within the editor too, so only commit once focus has actually left.
        const handleWriteOnBlur = (event: FocusEvent) => {
          const next = event.relatedTarget as Node | null
          if (next && view.dom.contains(next)) return
          if (saveTriggerRef.current !== 'manual') flushWriteRef.current?.()
          requestAnimationFrame(() => {
            if (cmViewRef.current === view) publishCursorToColumnSync(view, false)
          })
        }
        view.dom.addEventListener('focusout', handleWriteOnBlur)
	        cmKeydownCleanupRef.current = () => {
	          if (afterInput.timer) clearTimeout(afterInput.timer)
	          view.dom.removeEventListener('keydown', handleNativeKeydown, { capture: true })
	          view.dom.removeEventListener('focusin', handleVoiceFocus)
	          view.dom.removeEventListener('focusout', handleWriteOnBlur)
	        }
	        stripVimRegexHints(view.dom)
	        const panelObserver = new MutationObserver(() => stripVimRegexHints(view.dom))
	        panelObserver.observe(view.dom, { childList: true, subtree: true, characterData: true })
	        cmPanelCleanupRef.current = () => panelObserver.disconnect()
	        cmViewRef.current = view
        if (sourceRevision) typed?.saved(sourceRevision, view.state.doc)
        setVimModeState(useVim ? 'normal' : '')
        const cm = useVim ? getCM(view) : null
        if (cm) {
          cm.setOption('pcre', true)
          CM5.on(cm, 'vim-mode-change', (e: any) => {
            const nextMode = e.mode || 'normal'
            // Write boundary: leaving insert mode commits.
            if (vimModeRef.current === 'insert' && nextMode !== 'insert' && saveTriggerRef.current !== 'manual') flushWriteRef.current?.()
            setVimModeState(nextMode)
          })
          Vim.defineEx('write', 'w', () => {
            const current = cmViewRef.current?.state.doc.toString()
            if (current === undefined) return
            queueWriteRef.current?.(current)
            flushWriteRef.current?.()
          })
        }
        if (initialBlocked || conflictFilesRef.current.includes(normalizeFile(file)) || hasConflictMarkers(editorText)) {
          setStatus('dirty')
          setStatusText(hasConflictMarkers(editorText) ? 'Resolve conflict markers' : 'Held — someone else changed the same lines. Your text is safe here.')
        } else {
          setStatus('ready')
          setStatusText(trackedAnchorStatusText(sourceWindow))
          // Words that never reached the server are sent like words just typed.
          if (restored) queueWrite()
        }
	        const pendingPlace = pendingPlaceRef.current
	        if (pendingPlace && pendingPlace.file === normalizeFile(file)) {
	          pendingPlaceRef.current = null
	          showPlace(view, pendingPlace)
	          publishCursorToColumnSync(view)
	          return
	        }
	        const pendingJump = pendingJumpRef.current
	        if (pendingJump && normalizeFile(pendingJump.file) === normalizeFile(file)) {
	          pendingJumpRef.current = null
	          placeCursor(view, pendingJump)
	          if (!pendingJump.linked) publishCursorToColumnSync(view)
	          return
	        }
	        // Same gate as the follow effect: a Quarto (html-page) anchor scrolls
	        // the editor on load too. This was the one place still LaTeX-only, so
	        // opening a .qmd left the editor at the top instead of at the reader's
	        // place.
	        const initialAnchor = trackedAnchorRef.current
	        const anchorForThisFile = normalizeFile(initialAnchor.file) === normalizeFile(file) ? initialAnchor : null
	        if (!shouldScrollEditorForAnchor(anchorForThisFile) && !(Number(shape.props.line) > 1)) {
	          clearCursorLaser()
	          publishCursorToColumnSync(view)
	          return
	        }
	        try {
	          const targetLine = Math.max(1, Math.min(sourceWindow.targetLine, view.state.doc.lines))
	          const line = view.state.doc.line(targetLine)
	          view.dispatch({
	            selection: { anchor: line.from },
	            effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
	          })
	          updateCursorLaserFromView(view)
	          publishCursorToColumnSync(view)
	        } catch {
	          clearCursorLaser()
	        }
	      } catch (err: any) {
	        if (cancelled) return
            stopReview?.()
            stopReview = undefined
	        cmKeydownCleanupRef.current?.()
	        cmKeydownCleanupRef.current = null
	        cmPanelCleanupRef.current?.()
	        cmPanelCleanupRef.current = null
	        cmViewRef.current?.destroy()
        cmViewRef.current = null
        setFeedback(null)
        setStatus('error')
        setStatusText(err?.message || 'Failed to load source')
      }
    }

	    loadSource()
		    return () => {
		      cancelled = true
      stopReview?.()
      // Write boundary: leaving the file commits, as clicking out does.
      if (sourceRoomSocketRef.current === roomSocket && saveTriggerRef.current !== 'manual') flushWriteRef.current?.()
      if (sourceRoomSocketRef.current === roomSocket) sourceRoomSocketRef.current = null
      roomSocket?.close()
      roomDoc?.destroy()
		      cmKeydownCleanupRef.current?.()
	      cmKeydownCleanupRef.current = null
	      cmPanelCleanupRef.current?.()
	      cmPanelCleanupRef.current = null
	      cmViewRef.current?.destroy()
      cmViewRef.current = null
      paper.set([])
      setFeedback(null)
    }
  }, [doc?.projectName, file, useVim, activeDocumentVersion?.remote, activeDocumentVersion?.branch, activeDocumentVersion?.commit, activeDocumentVersion?.writable])

	  useEffect(() => {
	    const view = cmViewRef.current
    if (!view || !fullSourceRef.current || statusRef.current === 'dirty' || statusRef.current === 'syncing' || statusRef.current === 'error'
        || sourceConnectionNotice || Date.now() < sourceScrollUntilRef.current || sourceDrivenPositionRef.current !== null) return
    if (reviewRef.current || motionRef.current !== 'follow' || normalizeFile(trackedAnchor.file) !== normalizeFile(file)) return
    const sourceWindow = sourceWindowForText(fullSourceRef.current, trackedAnchor.line || shape.props.line || 1)
    sourceWindowRef.current = sourceWindow
    setStatusText(trackedAnchorStatusText(sourceWindow))
    if (qmdFaceRef.current === 'preview' && trackedAnchor.anchored && trackedAnchor.line != null) {
      setPreviewActiveLine(trackedAnchor.line)
    }
    // Canvas-to-editor follow: the editor scrolls to any anchored anchor,
    // synctex or html-page, and the cursor laser below points at the place:
    // PDF spans from `/source-cursor`, or the rendered element of an html page.
    if (!shouldScrollEditorForAnchor(trackedAnchor)) {
      clearCursorLaser()
      return
    }
    try {
      const targetLine = Math.max(1, Math.min(sourceWindow.targetLine, view.state.doc.lines))
      const line = view.state.doc.line(targetLine)
      view.dispatch({
        effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
      })
      updateCursorLaserFromView(view)
    } catch {
      clearCursorLaser()
    }
	  }, [file, shape.props.line, trackedAnchor.line, trackedAnchor.page, trackedAnchor.anchored, trackedAnchor.source])

  function restoreOutline(view: EditorView, path: string) {
    if (qmdFaceRef.current !== 'outline') return
    if (/\.qmd$/i.test(path)) {
      foldToDepth(view, outlineDepthRef.current, { separateNotes: true, showNotes: outlineNotesRef.current })
    } else if (isPaperSource(path)) {
      showPaperOutline(view, outlineDepthRef.current, paperScopeRef.current, false)
    }
  }

  function showPaperOutline(view: EditorView, depth: OutlineFoldDepth, scope: string, focus = true) {
    let shown = false
    try {
      const outline = foldPaper(view, file, depth, scope)
      setPaperSections(outline.sections)
      setPaperScope(outline.scope)
      setOutlineDepth(depth)
      setQmdFace('outline')
      shown = true
    } catch (error) {
      // The writer may still be typing a command or environment.
      // In Raw the scope picker is hidden. A deleted section must not
      // prevent the next attempt from opening the whole file.
      if (qmdFaceRef.current === 'raw') setPaperScope('')
      showLockNotice(error instanceof Error ? error.message : String(error))
    }
    if (focus) view.focus()
    return shown
  }

  function placeHere(): EditorPlace {
    const view = cmViewRef.current
    const here = { file: normalizeFile(fileRef.current), line: 1, face: qmdFaceRef.current, depth: outlineDepthRef.current, scope: paperScopeRef.current }
    if (!view) return here
    const { head } = view.state.selection.main
    const caret = view.coordsAtPos(head)
    const scroller = view.scrollDOM.getBoundingClientRect()
    return {
      ...here,
      line: view.state.doc.lineAt(head).number,
      head,
      cursor: roomTextRef.current?.toString() === view.state.doc.toString()
        ? Y.createRelativePositionFromTypeIndex(roomTextRef.current, head) : undefined,
      fromTop: caret && caret.top >= scroller.top && caret.bottom <= scroller.bottom ? caret.top - scroller.top : undefined,
      inserting: vimModeRef.current === 'insert',
    }
  }

  function showPlace(view: EditorView, place: EditorPlace) {
    const { doc: text } = view.state
    let head = place.head ?? text.line(Math.max(1, Math.min(place.line, text.lines))).from
    const room = roomTextRef.current
    // Words other people added above it meanwhile move the cursor with its sentence.
    const kept = place.cursor && room?.doc && Y.createAbsolutePositionFromRelativePosition(place.cursor, room.doc)
    if (kept && kept.type === room) head = kept.index
    if (place.section && place.face === 'outline') {
      try {
        const source = text.toString()
        head = selectTexOutline(/\.tex$/i.test(place.file) ? parseTexOutline(source) : parseMarkdownOutline(source), place.section).start
      } catch (error) { showLockNotice(error instanceof Error ? error.message : String(error)) }
    }
    if (place.reading) {
      const { file: reading, line } = place.reading
      // In a file this one brings in, that is the row it is brought in on.
      const input = reading === place.file ? undefined : texInputs(text.toString())
        .find(({ path }) => ('/' + reading.replace(/\.tex$/i, '')).endsWith('/' + normalizeFile(path).replace(/\.tex$/i, '')))
      if (reading === place.file) head = text.line(Math.max(1, Math.min(line, text.lines))).from
      else if (input) head = input.from
    }
    const cm = place.inserting && useVim ? getCM(view) : null
    if (cm) Vim.handleKey(cm, 'i', 'mapping')
    const anchor = Math.max(0, Math.min(head, text.length))
    view.dispatch({ selection: { anchor } })
    if (place.face === 'outline' && isPaperSource(place.file)) {
      if (!showPaperOutline(view, place.depth, place.scope) && place.scope) showPaperOutline(view, place.depth, '')
    } else if (place.face === 'outline') {
      setOutlineDepth(place.depth)
      setPrevEditFace('outline')
      setQmdFace('outline')
      foldToDepth(view, place.depth, { separateNotes: true, showNotes: outlineNotesRef.current })
    } else {
      if (qmdFaceRef.current === 'outline') {
        if (isPaperSource(place.file)) unfoldToFull(view)
        else unfoldOutlineToRaw(view)
      }
      setQmdFace(place.face)
    }
    view.dispatch({ effects: place.fromTop === undefined
      ? EditorView.scrollIntoView(anchor, { y: place.section ? 'start' : 'center' })
      : EditorView.scrollIntoView(anchor, { y: 'start', yMargin: place.fromTop }) })
    view.focus()
  }

  function goToPlace(place: EditorPlace) {
    const view = cmViewRef.current
    pendingJumpRef.current = null
    if (view && place.file === normalizeFile(fileRef.current)) {
      pendingPlaceRef.current = null
      showPlace(view, place)
      publishCursorToColumnSync(view)
      return
    }
    pendingPlaceRef.current = place
    // Follow goes on from here when the reader next moves the paper.
    setTrackedAnchor(prev => ({ ...prev, file: place.file, line: place.line, anchored: false }))
    setFile(place.file)
  }

  // Leaving a file sends what was typed in it, as leaving it any other way does.
  function openOutline(target: SourceJump) {
    const main = (window as Window & { __tldraw_editor__?: typeof editor }).__tldraw_editor__ || editor
    const returnTo = (place: EditorPlace) => () => {
      if (!containerRef.current) return undefined
      const here = placeHereRef.current()
      goToPlaceRef.current(place)
      return returnTo(here)
    }
    beginJump(main, { cameraOnly: true, restore: returnTo(placeHere()) }).arrive()
    goToPlace(outlinePlace(target))
  }
  const placeHereRef = useRef(placeHere)
  placeHereRef.current = placeHere
  const goToPlaceRef = useRef(goToPlace)
  goToPlaceRef.current = goToPlace
  const openOutlineRef = useRef(openOutline)
  openOutlineRef.current = openOutline

  const switchQmdFace = (
    nextFace: QmdEditorFace,
    opts?: { line?: number; outlineDepth?: OutlineFoldDepth },
  ) => {
    const view = cmViewRef.current
    if (isPaper) {
      if (!view) return
      if (nextFace === 'outline') showPaperOutline(view, outlineDepth, paperScope)
      else {
        unfoldToFull(view)
        setQmdFace('raw')
        view.focus()
      }
      return
    }
    const currentLine =
      opts?.line ??
      (qmdFace === 'preview'
        ? previewActiveLine
        : view
          ? view.state.doc.lineAt(view.state.selection.main.head).number
          : Math.max(1, Number(shape.props.line || 1)))

    if (nextFace === 'preview') {
      if (qmdFace === 'raw' || qmdFace === 'outline') {
        setPrevEditFace(qmdFace)
      }
      setPreviewActiveLine(currentLine)
      setPreviewSourceText(view ? view.state.doc.toString() : fullSourceRef.current)
      setQmdFace('preview')
      return
    }

    const positionCaret = (v: EditorView, targetLine: number) => {
      const row = v.state.doc.line(Math.max(1, Math.min(targetLine, v.state.doc.lines)))
      const head = v.state.selection.main.head
      // A preview jump or a folded-away line opens at the target row's start.
      const keepHead = qmdFace !== 'preview' && opts?.line === undefined && head >= row.from && head <= row.to
      const anchor = keepHead ? head : row.from
      v.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) })
    }

    if (nextFace === 'outline') {
      const targetDepth = opts?.outlineDepth ?? outlineDepth
      if (opts?.outlineDepth) setOutlineDepth(targetDepth)
      setPrevEditFace('outline')
      setQmdFace('outline')
      requestAnimationFrame(() => {
        const v = cmViewRef.current
        if (!v) return
        const anchorLine = anchorLineForOutlineDepth(v.state, currentLine, targetDepth)
        positionCaret(v, anchorLine)
        foldToDepth(v, targetDepth, { separateNotes: true, showNotes: previewNotes })
        v.focus()
      })
      return
    }

    setPrevEditFace('raw')
    setQmdFace('raw')
    requestAnimationFrame(() => {
      const v = cmViewRef.current
      if (!v) return
      unfoldOutlineToRaw(v)
      positionCaret(v, currentLine)
      v.focus()
    })
  }

  const changeOutlineDepth = (nextDepth: OutlineFoldDepth) => {
    const view = cmViewRef.current
    if (isPaper && view) return showPaperOutline(view, nextDepth, paperScope)
    setOutlineDepth(nextDepth)
    if (!view) return
    const curLine = view.state.doc.lineAt(view.state.selection.main.head).number
    const anchorLine = anchorLineForOutlineDepth(view.state, curLine, nextDepth)
    const safeLine = Math.max(1, Math.min(anchorLine, view.state.doc.lines))
    const docLine = view.state.doc.line(safeLine)
    view.dispatch({
      selection: { anchor: docLine.from },
      effects: EditorView.scrollIntoView(docLine.from, { y: 'center' }),
    })
    foldToDepth(view, nextDepth, { separateNotes: true, showNotes: previewNotes })
    view.focus()
  }

  const handleToggleLockFromPreview = (lineNumber: number) => {
    const view = cmViewRef.current
    if (!view || view.state.readOnly) return
    toggleHeadingLockInView(view, lineNumber)
    setPreviewSourceText(view.state.doc.toString())
  }

  const handleLibraryIconPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    stopEventPropagation(e)
    if (e.button !== 0) return
    const btnEl = e.currentTarget
    const startX = e.clientX
    const startY = e.clientY
    const pointerId = e.pointerId
    let dragging = false
    let badge: HTMLDivElement | null = null

    const removeBadge = () => {
      if (badge) {
        badge.remove()
        badge = null
      }
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) >= 8) {
        dragging = true
        badge = document.createElement('div')
        badge.className = 'fleet-source-editor-lib-drag-ghost'
        badge.textContent = 'Library'
        document.body.appendChild(badge)
      }
      if (badge) {
        badge.style.left = `${ev.clientX + 10}px`
        badge.style.top = `${ev.clientY + 10}px`
      }
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      removeBadge()
    }

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      cleanup()
    }

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      cleanup()
      const mainEd = getMainEditor(editor) || editor
      const dims = FLEET_TOOL_DIMS['fleet-deck-library'] || { w: 480, h: 540 }
      if (dragging) {
        const btnRect = btnEl.getBoundingClientRect()
        const insideButton =
          ev.clientX >= btnRect.left &&
          ev.clientX <= btnRect.right &&
          ev.clientY >= btnRect.top &&
          ev.clientY <= btnRect.bottom
        if (!insideButton) {
          void placeFleetShapeAtScreenPoint(
            mainEd,
            'fleet-deck-library',
            ev.clientX,
            ev.clientY,
            dims.w,
            dims.h,
            { layout: 'tiles', showNotes: true },
            { frame: frameFromHudPresence(mainEd, FLEET_HUD_VIEWPORT_ID as TLViewportId, !!getHudEditor()) },
          )
        }
        return
      }
      const existing = mainEd.getCurrentPageShapes().find(
        s => String(s.type) === 'fleet-deck-library' && isMyFleetShape(s),
      )
      if (existing) {
        void selectFleetShapeForLayout(mainEd, existing)
      } else {
        void createFleetShape(
          mainEd,
          'fleet-deck-library',
          shape.x,
          shape.y + Number(shape.props.h || 520) + 16,
          {
            w: Math.max(380, Number(shape.props.w || dims.w)),
            h: dims.h,
            layout: 'tiles',
            showNotes: true,
          },
        )
      }
    }

    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
  }

  useEffect(() => {
    const nextFile = normalizeFile(trackedAnchor.file)
    // Follow into another file only between the files of the document being
    // read (a root and its includes). A file opened for its own sake, such as
    // a transcript beside the deck, stays open.
    if (nextFile && nextFile !== file && motionRef.current === 'follow' && fileBelongsToAnchorDocument(file, trackedAnchor, lookupRef.current)
      && statusRef.current !== 'dirty' && statusRef.current !== 'syncing' && statusRef.current !== 'error' && !sourceConnectionNotice) {
      outlineGoesOnRef.current = isPaper && qmdFaceRef.current === 'outline'
      setFile(nextFile)
    }
  }, [file, trackedAnchor.file])

  const noteEditorLines = (view: EditorView) => {
    const ranges = view.visibleRanges
    if (!ranges.length) return
    const first = view.state.doc.lineAt(ranges[0].from).number
    const last = view.state.doc.lineAt(ranges[ranges.length - 1].to).number
    const cursor = view.state.doc.lineAt(view.state.selection.main.head).number
    setEditorLines(prev => prev && prev.first === first && prev.last === last && prev.cursor === cursor ? prev : { first, last, cursor })
  }
  const scrollEditorToLine = (lineNumber: number) => {
    const view = cmViewRef.current
    if (!view) return
    const line = view.state.doc.line(Math.max(1, Math.min(lineNumber, view.state.doc.lines)))
    view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
  }
  const showLineInDocument = useCallback((lineNumber: number) => {
    const mainEditor = typeof window === 'undefined' ? undefined
      : (window as Window & { __tldraw_editor__?: HtmlCenteringEditor }).__tldraw_editor__
    if (!mainEditor) return
    const originatingShapeId = htmlSourceAnchorForViewport(mainEditor)?.shapeId || trackedAnchorRef.current.shapeId
    jumpCanvasToSourceLineWithLookup(mainEditor, file, lineNumber, {
      lookup: lookupRef.current,
      preferredShapeId: originatingShapeId,
      followedSlide: { current: null },
    })
  }, [file])

  // The files a paper brings in, by the path its `\input` gives.
  const inputsRef = useRef(new Map<string, OutlineInput | null>())
  useEffect(() => { inputsRef.current.clear() }, [doc?.projectName, file])
  const outlineInput = useCallback((path: string): OutlineInput | null => {
    const project = doc?.projectName
    const known = inputsRef.current.get(path)
    if (known !== undefined || !project) return known ?? null
    inputsRef.current.set(path, null)
    void (async () => {
      const files = await acceptedSourcePaths(project)
      const name = normalizeFile(/\.\w+$/.test(path) ? path : path + '.tex')
      const folder = fileRef.current.split('/').slice(0, -1)
      // TeX looks from the main file's folder, which one of these is.
      const found = [...Array(folder.length + 1).keys()].map(deep => [...folder.slice(0, deep), name].join('/'))
        .find(candidate => files.includes(candidate))
      if (!found) return
      const response = await fetch(projectApiPath(project, '/source/' + encodeURIComponent(found)))
      if (!response.ok) return
      const title = outlineSections(parseTexOutline(await response.text()))[0]?.title || basename(found)
      inputsRef.current.set(path, { file: found, title })
      cmViewRef.current?.dispatch({ effects: outlineRowsChanged.of(null) })
    })().catch(() => {})
    return null
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.projectName, file])
  const openInputOutline = useCallback((path: string) => openOutlineRef.current({ file: path, line: 1, outline: {} }), [])

  useEffect(() => {
    const extension = isPaper && qmdFace === 'outline'
      ? paperOutlineRows({ file, macros: { ...FALLBACK_TIP_MACROS, ...getActiveMacros(), ...projectMacros }, input: outlineInput, open: openInputOutline })
      : isQmd && qmdFace === 'outline'
      ? outlineReading({ project: doc?.projectName || '', file, pictures: previewPictures, notes: previewNotes,
        macros: { ...getActiveMacros(), ...projectMacros }, jump: showLineInDocument, onTrackFocus: setTrackFocus })
      : []
    readingExtensionRef.current = qmdFace === 'outline' ? [extension, cutWholeRows()] : extension
    const view = cmViewRef.current
    if (view) view.dispatch({ effects: readingCompartment.current.reconfigure(readingExtensionRef.current) })
  }, [isQmd, isPaper, qmdFace, doc?.projectName, file, previewPictures, previewNotes, projectMacros, showLineInDocument, outlineInput, openInputOutline])
  useEffect(() => {
    const view = cmViewRef.current
    if (view) view.dispatch({ effects: readingCompartment.current.reconfigure(readingExtensionRef.current) })
  }, [status])

  const handlePointerDown = (e: any) => {
    stopEventPropagation(e)
    const target = e.target as Node
    if (!cmHostRef.current?.contains(target) && !secondaryCmHostRef.current?.contains(target)) return
    requestAnimationFrame(() => {
      if (secondaryCmHostRef.current?.contains(target)) activateVoiceEditor(secondaryCmViewRef.current)
      else activateVoiceEditor(cmViewRef.current)
    })
  }
  const handleKeyDown = (e: any) => {
    const target = e.target as Node
    if (!cmHostRef.current?.contains(target) && !secondaryCmHostRef.current?.contains(target)) return
    stopEventPropagation(e)
  }
  const handleWheel = (e: any) => {
    stopEventPropagation(e)
    linkedReview.current?.cancel()
    if (isQmd && qmdFace === 'preview') return
    if (!followSource) return
    if (e.ctrlKey || !e.deltaY) return
    const mainEditor = (typeof window !== 'undefined' && (window as any).__tldraw_editor__) || editor
    const currentLine = trackedAnchor.line || sourceWindowRef.current.targetLine || shape.props.line || 1
    const pdfEntry = centerDocumentOnSourceLine(mainEditor, lookupRef.current, file, currentLine + editorWheelLineDelta(e.deltaY))
    if (pdfEntry) {
      setTrackedAnchor({ file: pdfEntry.file, line: pdfEntry.line, page: pdfEntry.page, source: 'synctex', anchored: true })
      return
    }
    // Let CodeMirror perform the user's scroll. Follow the line it actually
    // reveals; deriving another scroll from wheel deltas double-counts native
    // movement and makes small trackpad deltas jump whole source blocks.
    sourceScrollUntilRef.current = Date.now() + 500
  }
  const handleSourceScroll = (e: any) => {
    if (e.target === cmViewRef.current?.scrollDOM) linkedReview.current?.cancel()
    if (!followSource) return
    const view = cmViewRef.current
    if (!view || e.target !== view.scrollDOM || Date.now() >= sourceScrollUntilRef.current) return
    if (sourceScrollRafRef.current !== null) cancelAnimationFrame(sourceScrollRafRef.current)
    sourceScrollRafRef.current = requestAnimationFrame(() => {
      sourceScrollRafRef.current = null
      if (getPref('source-editor-motion') !== 'follow') return
      const view = cmViewRef.current
      if (!view || statusRef.current === 'dirty' || statusRef.current === 'syncing') return
      const rect = view.scrollDOM.getBoundingClientRect()
      const block = view.lineBlockAtHeight(rect.top + rect.height / 2 - view.documentTop)
      const atEnd = view.scrollDOM.scrollTop + view.scrollDOM.clientHeight >= view.scrollDOM.scrollHeight - 1
      const line = atEnd ? view.state.doc.lines : view.state.doc.lineAt(block.from).number
      const mainEditor = (typeof window !== 'undefined' && (window as any).__tldraw_editor__) || editor
      const originatingShapeId = htmlSourceAnchorForViewport(mainEditor)?.shapeId || trackedAnchorRef.current.shapeId
      const htmlEntry = centerDocumentOnHtmlSourceLine(mainEditor, file, line, atEnd ? -1 : 1, originatingShapeId, followedSlideRef)
      if (!htmlEntry) return
      // Do not feed this camera move back through scrollIntoView. The user's
      // native scroll (and selection) remains authoritative.
      sourceDrivenPositionRef.current = readerPositionKey(mainEditor)
      sourceScrollRafRef.current = requestAnimationFrame(() => {
        sourceScrollRafRef.current = null
        sourceDrivenPositionRef.current = readerPositionKey(mainEditor)
      })
    })
  }
  const currentFileConflicted = conflictFiles.includes(normalizeFile(file))
  const canResolveConflict = currentFileConflicted && !sourceHasConflictMarkers && status !== 'syncing'
  // Where the held conflict is. Markers in the editor are read directly; a merge
  // view's markers are in the room text it split; a marker-free hold is the
  // editor's text against the accepted text it is held against.
  const conflictMode: ConflictMode = sourceHasConflictMarkers
    ? 'markers'
    : conflictMergeActive && hasConflictMarkers(conflictRaw.text) ? 'merge-view' : 'held'
  // The accepted text read for this hold; a later hold or file reads it again.
  const conflictAcceptedKey = `${normalizeFile(file)}:${conflictHeldTick}`
  const heldAccepted = conflictAccepted?.key === conflictAcceptedKey ? conflictAccepted : null
  const conflictRegions = useMemo<ConflictRegion[] | null>(() => {
    if (!currentFileConflicted) return []
    if (conflictMode === 'markers') return markerConflictRegions(conflictDocText)
    if (conflictMode === 'merge-view') return markerConflictRegions(conflictRaw.text, conflictRaw.side)
    if (!heldAccepted || heldAccepted.text === null) return null
    return heldConflictRegions(conflictDocText, heldAccepted.text)
  }, [currentFileConflicted, conflictMode, heldAccepted, conflictDocText, conflictRaw])
  useEffect(() => {
    if (!currentFileConflicted || conflictMode !== 'held' || !doc?.projectName || !file) return
    let cancelled = false
    const key = conflictAcceptedKey
    void (async () => {
      try {
        const sourcePath = await resolveSourceFilePath(file)
        const response = await fetch(projectApiPath(doc.projectName, `/source/${encodeURIComponent(sourcePath)}`))
        const body = await response.text()
        if (cancelled) return
        if (!response.ok) throw new Error(`GET source/${sourcePath} answered ${response.status}: ${body.slice(0, 200)}`)
        setConflictAccepted({ key, text: body, revision: response.headers.get('X-TLDA-Source-Revision'), error: null })
      } catch (error: unknown) {
        if (!cancelled) setConflictAccepted({ key, text: null, revision: null, error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentFileConflicted, conflictMode, doc?.projectName, file, conflictAcceptedKey])
  useEffect(() => {
    const lines = (conflictRegions || []).map((region) => ({ from: region.line, to: region.endLine }))
    conflictLinesRef.current = lines
    const view = cmViewRef.current
    if (view) view.dispatch({ effects: setConflictLines.of(lines) })
    // A conflict that has just appeared is scrolled to once, at its first region.
    if (!currentFileConflicted) { conflictScrolledRef.current = null; return }
    const key = `${normalizeFile(file)}:${conflictMode}`
    if (view && lines.length && conflictScrolledRef.current !== key) {
      conflictScrolledRef.current = key
      const line = view.state.doc.line(Math.max(1, Math.min(lines[0].from, view.state.doc.lines)))
      view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
    }
  }, [conflictRegions, currentFileConflicted, conflictMode, file])
  const jumpToConflictLine = (lineNumber: number) => {
    const view = cmViewRef.current
    if (!view) return
    const line = view.state.doc.line(Math.max(1, Math.min(lineNumber, view.state.doc.lines)))
    view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
    view.focus()
  }
  const notice = currentFileConflicted
    ? conflictNotice({
        file: normalizeFile(file),
        mode: conflictMode,
        regions: conflictRegions,
        acceptedRevision: conflictMode === 'held' ? heldAccepted?.revision : conflictRevision,
        serverRows: serverConflictRows.map((row) => ({ ...row, file: row?.file ? normalizeFile(row.file) : row?.file })),
        acceptedError: heldAccepted?.error ?? null,
        choiceKeepsBoth,
      })
    : null
  const secondaryFile = sourceSplit
    ? normalizeFile(file) === normalizeFile(sourceSplit.beforeFile)
      ? normalizeFile(sourceSplit.afterFile)
      : normalizeFile(file) === normalizeFile(sourceSplit.afterFile)
        ? normalizeFile(sourceSplit.beforeFile)
        : null
    : null
  const primaryOnTop = !sourceSplit || normalizeFile(file) === normalizeFile(sourceSplit.beforeFile)

  useEffect(() => {
    if (!doc?.projectName || !secondaryFile || !secondaryCmHostRef.current) {
      secondaryCmViewRef.current?.destroy()
      secondaryCmViewRef.current = null
      return
    }

    const projectName = doc.projectName
    const activeSecondaryFile = secondaryFile
    const activeSplit = sourceSplit
    let cancelled = false
    let keydownCleanup: (() => void) | null = null
    let panelCleanup: (() => void) | null = null
    let room: SourceRoomClient | null = null
    let remote = false
    let savedText = ''
    let writeTimer: number | null = null
    const send = () => {
      if (writeTimer === null) return
      window.clearTimeout(writeTimer)
      writeTimer = null
      room?.flush()
    }
    const leavePage = (event: Event) => {
      if ((event.type === 'pagehide' || document.visibilityState === 'hidden') && saveTriggerRef.current !== 'manual') send()
    }
    window.addEventListener('pagehide', leavePage)
    document.addEventListener('visibilitychange', leavePage)

    async function loadSecondarySource() {
      try {
        const sourcePath = await resolveSourceFilePath(activeSecondaryFile)
        if (cancelled) return
        const live = joinSourceRoom({
          url: () => sourceSyncPath(projectName, sourcePath),
          editedBy: () => browserEditedBy() || null,
          onRemote: apply => {
            remote = true
            try { apply() } finally { remote = false }
          },
          onStatus: message => {
            if (message.status === 'synced' || message.status === 'queued') {
              savedText = live.ytext.toString()
              if (writeTimer === null) recoverySnapshotStore.clearSourceEditorDraft(projectName, sourcePath)
            } else if (!cancelled && (message.status === 'conflict' || message.status === 'error')) {
              setStatus('error')
              setStatusText(`${activeSecondaryFile}: ${message.status === 'conflict'
                ? 'Held — someone else changed the same lines. Your text is safe here.'
                : `Not published — your text is saved here. ${message.error || ''}`.trim()}`)
            }
          },
        })
        room = live
        const sourceRevision = await live.ready
        if (cancelled || !secondaryCmHostRef.current) return
        savedText = live.ytext.toString()
        const kept = recoverySnapshotStore.getSourceEditorDraft(projectName, sourcePath)?.undelivered
        const restored = !!kept && live.restore(kept)
        const text = live.ytext.toString()

        keydownCleanup?.()
        panelCleanup?.()
        secondaryCmViewRef.current?.destroy()
        const keepDraft = (state: EditorState) => recoverySnapshotStore.saveSourceEditorDraft({
          project: projectName, file: sourcePath, text: state.doc.toString(), savedText, undelivered: live.undelivered(),
          baseRevision: sourceRevision, selectionAnchor: state.selection.main.head,
        })
        const armWrite = () => {
          if (writeTimer !== null) window.clearTimeout(writeTimer)
          writeTimer = saveTriggerRef.current === 'pause' ? window.setTimeout(send, idleWriteMs()) : HELD_WRITE
        }
        if (restored) armWrite()
        const startState = EditorState.create({
          doc: text,
          extensions: [
            sourceEditorHistoryKeymap,
            Prec.highest(keymap.of([{ key: 'Mod-s', run: () => { send(); return true }, preventDefault: true }])),
            ...(useVim ? [vim(), vimEscapeBeforeCompletion(leaveVimModeWithEscape)] : []),
            lineNumbers(),
            history({ minDepth: 10000 }),
            remoteEditsStayOutOfHistory(() => remote),
            ...sourceLanguageFor(activeSecondaryFile),
            yCollab(live.ytext, null),
            EditorView.lineWrapping,
            sourceEditorTheme,
            EditorView.updateListener.of((update) => {
              if (update.selectionSet && !voiceApplyingRef.current && voiceSessionRef.current?.view === update.view) {
                voiceSessionRef.current = { view: update.view }
                notifyAccumulatorCursorMoved()
              }
              if (!update.docChanged) return
              if (remote) return
              keepDraft(update.state)
              armWrite()
            }),
            keymap.of([...defaultKeymap, ...historyKeymap]),
          ],
        })
        const view = new EditorView({ state: startState, parent: secondaryCmHostRef.current })
        foldChunksOnOpen(view, activeSecondaryFile)
        const handleNativeKeydown = (event: KeyboardEvent) => {
          const key = String(event.key || '').toLowerCase()
          const mod = event.metaKey || event.ctrlKey
          if (!mod || event.altKey || (key !== 'z' && key !== 'y')) return
          event.preventDefault()
          event.stopPropagation()
          const cm = useVim ? getCM(view) : null
          if (cm && !cm.state.vim?.insertMode) {
            vimUndoRedo((vimKey) => Vim.handleKey(cm, vimKey, 'user'), key === 'y' || event.shiftKey)
            return
          }
          if (key === 'y' || event.shiftKey) redo(view)
          else undo(view)
        }
        view.dom.addEventListener('keydown', handleNativeKeydown, { capture: true })
        const handleVoiceFocus = () => activateVoiceEditor(view)
        view.dom.addEventListener('focusin', handleVoiceFocus)
        // The same boundary as the main pane: clicking out commits.
        const handleWriteOnBlur = (event: FocusEvent) => {
          const next = event.relatedTarget as Node | null
          if (!(next && view.dom.contains(next)) && saveTriggerRef.current !== 'manual') send()
        }
        view.dom.addEventListener('focusout', handleWriteOnBlur)
        keydownCleanup = () => view.dom.removeEventListener('keydown', handleNativeKeydown, { capture: true })
        const previousKeydownCleanup = keydownCleanup
        keydownCleanup = () => {
          previousKeydownCleanup?.()
          view.dom.removeEventListener('focusin', handleVoiceFocus)
          view.dom.removeEventListener('focusout', handleWriteOnBlur)
        }
        stripVimRegexHints(view.dom)
        const panelObserver = new MutationObserver(() => stripVimRegexHints(view.dom))
        panelObserver.observe(view.dom, { childList: true, subtree: true, characterData: true })
        panelCleanup = () => panelObserver.disconnect()
        const cm = useVim ? getCM(view) : null
        if (cm) cm.setOption('pcre', true)
        secondaryCmViewRef.current = view
        const targetLine = Math.max(1, Math.min(
          activeSplit && normalizeFile(activeSecondaryFile) === normalizeFile(activeSplit.beforeFile)
            ? activeSplit.beforeLine
            : activeSplit?.afterLine || 1,
          view.state.doc.lines,
        ))
        const line = view.state.doc.line(targetLine)
        view.dispatch({
          selection: { anchor: line.from },
          effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
        })
      } catch (err: unknown) {
        if (cancelled) return
        secondaryCmViewRef.current?.destroy()
        secondaryCmViewRef.current = null
        setStatus('error')
        const message = err instanceof Error ? err.message : 'Failed to load source'
        setStatusText(`${activeSecondaryFile}: ${message}`)
      }
    }

    void loadSecondarySource()
    return () => {
      cancelled = true
      window.removeEventListener('pagehide', leavePage)
      document.removeEventListener('visibilitychange', leavePage)
      if (saveTriggerRef.current !== 'manual') send()
      keydownCleanup?.()
      panelCleanup?.()
      room?.close()
      secondaryCmViewRef.current?.destroy()
      secondaryCmViewRef.current = null
    }
  }, [doc?.projectName, secondaryFile, sourceSplit?.beforeFile, sourceSplit?.beforeLine, sourceSplit?.afterFile, sourceSplit?.afterLine, useVim])

  const applyConflictSide = (side: ConflictSide) => {
    const view = cmViewRef.current
    if (!view) return
    const rawText = conflictRawTextRef.current || view.state.doc.toString()
    const mergeDocs = conflictMergeDocs(rawText, side)
    if (!mergeDocs) {
      // Held, with no markers in the document: there are no sides to split, so
      // 'ours' is the plain statement "keep what I have" — publish this text
      // against the head the room is holding against, which is what the
      // 'resolved' control does. Without this the button did nothing at all:
      // it fell through to the 'theirs' branch below and returned on the first
      // test.
      if (side === 'ours' && heldConflictFile === normalizeFile(file) && !choosingIncoming) {
        resolveConflict()
        return
      }
      if (side !== 'theirs' || heldConflictFile !== normalizeFile(file) || choosingIncoming || !doc?.projectName) return
      const heldText = view.state.doc.toString()
      const generation = sourceLoadGenerationRef.current
      const isCurrentPane = () => cmViewRef.current === view && sourceLoadGenerationRef.current === generation
      view.contentDOM.blur()
      voiceSessionRef.current = null
      if (voiceUpdateRef.current) clearVoiceAccumulator(voiceUpdateRef.current)
      if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
      writeTimerRef.current = null
      view.dispatch({ effects: incomingEditabilityRef.current.reconfigure([
        EditorState.readOnly.of(true), EditorView.editable.of(false),
      ]) })
      setChoosingIncoming(true)
      setStatus('syncing')
      setStatusText('Choosing incoming version...')
      void (async () => {
        try {
          const sourcePath = await resolveSourceFilePath(file)
          const response = await fetch(projectApiPath(doc.projectName, `/source/${encodeURIComponent(sourcePath)}`))
          if (!response.ok) throw new Error(`source ${response.status}`)
          const revision = response.headers.get('X-TLDA-Source-Revision')
          if (!revision || !/^[0-9a-f]{40}$/i.test(revision)) throw new Error('Incoming source has no revision')
          const incomingText = await response.text()
          if (!isCurrentPane()) return
          if (view.state.doc.toString() !== heldText) {
            setStatus('dirty')
            setStatusText('Incoming version not chosen — your held text changed while it was loading. Your text is retained.')
            return
          }
          // The room transaction preserves held text in its baseline parent,
          // adopts the requested bytes, and refuses if this accepted head moved.
          // Its room updates, rather than a local buffer replacement, show the result.
          await writeSourceFile(sourcePath, incomingText, revision, 'accepted')
        } catch (error: unknown) {
          if (!isCurrentPane()) return
          setStatus('dirty')
          const message = error instanceof Error ? error.message : 'Could not choose incoming version'
          setStatusText(`Incoming version not chosen — ${message}`)
        } finally {
          if (isCurrentPane()) {
            view.dispatch({ effects: incomingEditabilityRef.current.reconfigure([]) })
            setChoosingIncoming(false)
          }
        }
      })()
      return
    }
    conflictSideRef.current = side
    setConflictRaw((raw) => ({ ...raw, side }))
    const original = getOriginalDoc(view.state)
    const originalChanges = ChangeSet.of(
      { from: 0, to: original.length, insert: mergeDocs.originalText },
      original.length,
    )
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: mergeDocs.currentText },
      effects: updateOriginalDoc.of({
        doc: Text.of(mergeDocs.originalText.split(/\r?\n/)),
        changes: originalChanges,
      }),
    })
  }
  const resolveConflict = () => {
    const view = cmViewRef.current
    if (!view || !canResolveConflict) return
    const currentText = view.state.doc.toString()
    if (hasConflictMarkers(currentText)) return
    setServerConflictFiles((prev) => prev.filter((candidate) => candidate !== normalizeFile(file)))
    saveSeqRef.current += 1
    const seq = saveSeqRef.current
    if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
    writeTimerRef.current = null
    void writeSource(currentText, seq, conflictMode === 'held' && loadedSourceRevisionRef.current ? 'held' : undefined)
  }
  const chooseDocumentVersion = async (value: string) => {
    if (status === 'dirty' || status === 'syncing' || versionPickerBusy) return
    if (!value) {
      setActiveDocumentVersion(null)
      return
    }
    const version = documentVersions.find(candidate => documentVersionKey(candidate) === value)
    if (!version || !doc?.projectName) return
    if (!version.writable) {
      setActiveDocumentVersion(version)
      return
    }
    cmViewRef.current?.contentDOM.blur()
    voiceSessionRef.current = null
    if (voiceUpdateRef.current) clearVoiceAccumulator(voiceUpdateRef.current)
    setVersionPickerBusy(true)
    setStatus('loading')
    setStatusText(`Opening ${documentVersionLabel(version)}...`)
    try {
      const response = await fetch(projectApiPath(doc.projectName, '/remotes'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation: 'checkout',
          name: version.remote,
          branch: version.branch,
          revision: version.commit,
        }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok || payload?.ok === false) throw new Error(payload?.error || `checkout ${response.status}`)
      setActiveDocumentVersion(version)
    } catch (error: unknown) {
      setStatus('error')
      setStatusText(error instanceof Error ? error.message : 'Could not open document version')
    } finally {
      setVersionPickerBusy(false)
    }
  }
  // Follow off: the deck's place is off the editor's screen. A quiet cue names
  // it (the slide or section, not a line number); clicking rejoins. It sits
  // over the editor's corner and takes no room, so nothing moves when it comes
  // and goes.
  const following = motion === 'follow'
  const apart = !following && !!deckAnchor?.line && !!editorLines
    && deckAnchor.file === normalizeFile(file)
    && (deckAnchor.line < editorLines.first || deckAnchor.line > editorLines.last)
  const rejoinTitle = deckAnchor?.title || `line ${deckAnchor?.line}`
  const writeHeld = status === 'dirty' && saveTrigger !== 'pause' && !currentFileConflicted && !sourceConnectionNotice
  const showStatusBar = status === 'loading' || status === 'dirty' || status === 'syncing' || status === 'error' || !!sourceConnectionNotice
  const reserveStatusBar = useVim || showStatusBar
  const showVersionPicker = documentVersions.length > 0
  const showFacebar = (isQmd || isPaper) && !settingsOpen
  const isWritablePane = !activeDocumentVersion || activeDocumentVersion.writable
  const canCheck = review && isWritablePane && !currentFileConflicted && /\.(tex|qmd)$/i.test(file)
  useEffect(() => {
    const view = cmViewRef.current
    const project = doc?.projectName
    if (!prose || !canCheck) {
      setProseStatus('')
      return
    }
    if (status !== 'ready' && status !== 'synced') {
      setProseStatus(status === 'error' ? 'Prose check paused after a source error.' :
        status === 'loading' ? 'Waiting for the source to load…' : 'Prose check paused until changes sync.')
      return
    }
    if (!view || !project) return
    setProseStatus('Checking prose…')
    const abort = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const path = await resolveSourceFilePath(file)
        if (abort.signal.aborted) return
        const url = projectApiPath(project, '/history/prose-review?file=' + encodeURIComponent(path)
          + (/\.tex$/i.test(path) ? '&paper=1' : ''))
        const count = await checkEditorProse(view, url, abort.signal, pending => pendingPaper.set(pending))
        if (count != null && !abort.signal.aborted) setProseStatus(count === 1 ? '1 suggestion' : count + ' suggestions')
      } catch (error) {
        if (!abort.signal.aborted) setProseStatus(error instanceof Error ? error.message : 'Prose check unavailable')
      }
    }, 500)
    return () => { clearTimeout(timer); abort.abort(); pendingPaper.set(null) }
  }, [canCheck, prose, doc?.projectName, file, status, checkedRevision, useVim, pendingPaper])

  useEffect(() => {
    if (!canCheck || !prose) return
    const view = cmViewRef.current
    return () => {
      if (view && view === cmViewRef.current) view.dispatch({ effects: proseResults.of([]) })
    }
  }, [canCheck, prose, file])

	  return (
	    <div
	      ref={containerRef}
	      className={`fleet-shape fleet-source-editor fleet-chat-shape${reserveStatusBar ? ' fleet-source-editor-with-status' : ''}${showVersionPicker ? ' fleet-source-editor-with-version-picker' : ''}${versionPickerBusy ? ' fleet-source-editor-version-busy' : ''}${showFacebar ? ' fleet-source-editor-with-facebar' : ''}`}
      data-fleet-layout={isTwoMarginLayoutShape(shape) ? 'both-margins' : undefined}
      style={{ width: shape.props.w, height: shape.props.h, ...styleVars, ['--source-editor-offscreen-right' as string]: `${offscreenRight}px` }}
      onPointerDown={handlePointerDown}
      onPointerMove={stopEventPropagation}
      onKeyDown={handleKeyDown}
      onWheel={handleWheel}
      onScrollCapture={handleSourceScroll}
    >
      {!shape.meta?.inViewer && <FleetPanelButtonGroup editor={editor} shape={shape}>
        {isWritablePane && !currentFileConflicted && <>
          <button type="button" className={`fleet-layout-btn${review ? ' active' : ''}`}
            title="Review highlights" aria-label="Review highlights" aria-pressed={review}
            onPointerDown={stopEventPropagation} onClick={() => toggleReview(!review)}>✎</button>
        </>}
        <button
          type="button"
          className={`fleet-layout-btn${following ? ' active' : ''}`}
          aria-label="Follow"
          aria-pressed={following}
          onPointerDown={event => {
            stopEventPropagation(event)
            // Toggling Follow mid-edit must leave the next key with the same Vim pane.
            if (cmViewRef.current?.hasFocus || secondaryCmViewRef.current?.hasFocus) event.preventDefault()
          }}
          onTouchStart={stopEventPropagation}
          onTouchEnd={stopEventPropagation}
          onClick={() => {
            followedSlideRef.current = null
            lastReaderKeyRef.current = null; lastReaderPartsRef.current = null
            setPref('source-editor-motion', following ? 'off' : 'follow')
          }}
          title={following ? 'Follow: on — click to turn it off' : 'Follow: off — click to turn it on'}
        >↳</button>
        <button
          type="button"
          className={`fleet-layout-btn${settingsOpen ? ' active' : ''}`}
          aria-label="Editor settings"
          aria-pressed={settingsOpen}
          onPointerDown={stopEventPropagation}
          onTouchStart={stopEventPropagation}
          onTouchEnd={stopEventPropagation}
          onClick={() => setSettingsOpen(open => !open)}
          title={settingsOpen ? 'Back to the editor' : 'Editor settings'}
        >{settingsOpen ? '▢' : '⊛'}</button>
      </FleetPanelButtonGroup>}
      {settingsOpen && (
        <div className="fleet-source-editor-settings" onPointerDown={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}>
          <fieldset>
            <legend>Keyboard</legend>
            <label>
              <input type="checkbox" checked={useVim} onChange={event => setVimMode(event.currentTarget.checked)} />
              Vim mode
            </label>
          </fieldset>
          {SETTINGS.map(group => (
            <fieldset key={group.pref}>
              <legend>{group.title}</legend>
              {group.options.map(option => (
                <label key={String(option.value)} title={option.hint}>
                  <input
                    type="radio"
                    name={`${shape.id}-${group.pref}`}
                    checked={getPref(group.pref) === option.value}
                    onChange={() => { lastReaderKeyRef.current = null; lastReaderPartsRef.current = null; setPref(group.pref, option.value as never) }}
                  />
                  {option.label}
                </label>
              ))}
            </fieldset>
          ))}
          <fieldset>
            <legend>Highlight alpha ({Math.round(laserAlpha * 100)}%)</legend>
            <div className="fleet-source-editor-alpha-row">
              <input
                type="range"
                aria-label="Highlight alpha"
                min={0}
                max={100}
                step={5}
                value={Math.round(laserAlpha * 100)}
                onChange={event => {
                  const next = Math.max(0, Math.min(1, Number(event.currentTarget.value) / 100))
                  laserAlphaRef.current = next
                  setLaserAlpha(next)
                  writeLaserAlpha(next)
                  if (next <= 0) clearCursorLaser()
                  else if (cmViewRef.current) updateCursorLaserFromView(cmViewRef.current)
                }}
              />
              {Math.round(laserAlpha * 100) !== 85 && (
                <button
                  type="button"
                  onClick={() => {
                    laserAlphaRef.current = DEFAULT_LASER_ALPHA
                    setLaserAlpha(DEFAULT_LASER_ALPHA)
                    writeLaserAlpha(DEFAULT_LASER_ALPHA)
                    if (cmViewRef.current) updateCursorLaserFromView(cmViewRef.current)
                  }}
                >
                  Reset (85%)
                </button>
              )}
            </div>
          </fieldset>
          {/\.(qmd|md|markdown|rmd)$/i.test(file || '') && (
            <fieldset>
              <legend>Fold the source</legend>
              {([[1, 'Sections', 'Ctrl-Alt-1'], [2, 'Slides', 'Ctrl-Alt-2'], [3, 'Top bullets', 'Ctrl-Alt-3'], [0, 'Unfold all', 'Ctrl-Alt-0']] as const).map(([depth, label, key]) => (
                <button key={depth} type="button" title={key} onClick={() => {
                  const view = cmViewRef.current
                  if (view && depth) foldToDepth(view, depth, { separateNotes: isQmd })
                  else if (view) unfoldToFull(view)
                  setSettingsOpen(false)
                }}>{label}</button>
              ))}
            </fieldset>
          )}
        </div>
      )}
      {showVersionPicker && (
        <label
          className="fleet-source-editor-version-picker"
          onPointerDown={stopEventPropagation}
          title={activeDocumentVersion ? documentVersionLabel(activeDocumentVersion) : 'Current document'}
        >
          {/* A small branch icon; the native select sits invisibly over it so a click opens the list. */}
          <svg className="fleet-source-editor-branch-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <circle cx="4" cy="3" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="4" cy="13" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="12" cy="5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <path d="M4 4.6v6.8M12 6.6c0 3-8 2.4-8 4.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
          </svg>
          <select
            aria-label="Document version"
            value={activeDocumentVersion ? documentVersionKey(activeDocumentVersion) : ''}
            disabled={status === 'dirty' || status === 'syncing' || versionPickerBusy}
            onChange={(event) => { void chooseDocumentVersion(event.currentTarget.value) }}
          >
            <option value="">Current document</option>
            {documentVersions.map(version => (
              <option key={documentVersionKey(version)} value={documentVersionKey(version)}>
                {documentVersionLabel(version)}{version.writable ? '' : ' · view only'}
              </option>
            ))}
          </select>
        </label>
      )}
      {currentFileConflicted && notice && (
        <div className="fleet-source-editor-conflict" onPointerDown={stopEventPropagation}>
          <div className="fleet-source-editor-conflict-notice" role="status">
            <div>{notice.title}</div>
            <div>{notice.regionsLine}</div>
            {notice.regions.map((region) => (
              <div key={region.line}>
                <button type="button" onClick={() => jumpToConflictLine(region.line)} title={`Go to line ${region.line}`}>{region.label}</button>
                {' '}{notice.yoursName}: {region.yours} · {notice.theirsName}: {region.theirs}
              </div>
            ))}
            {notice.reported && <div>{notice.reported}</div>}
            <div>{notice.choice}</div>
          </div>
          {/* Enabled in the held state too, where there are no markers to split
              and 'ours' means "publish what is in front of me" — the
              same condition 'theirs' already uses. Measured on 2026-10-22 in the
              real editor, held on a real collision: ours:disabled,
              theirs:enabled, resolved:enabled. The 'ours' button looked
              unresponsive. */}
          <button type="button" onClick={() => applyConflictSide('ours')} disabled={choosingIncoming || (!sourceHasConflictMarkers && !conflictMergeActive && !currentFileConflicted)}>{conflictMode === 'held' ? 'keep' : 'use'} {notice.yoursName}</button>
          <button type="button" onClick={() => applyConflictSide('theirs')} disabled={choosingIncoming || (!sourceHasConflictMarkers && !conflictMergeActive && !currentFileConflicted)}>{conflictMode === 'held' ? 'take' : 'use'} {notice.theirsName}</button>
          <button type="button" onClick={resolveConflict} disabled={choosingIncoming || !canResolveConflict}>resolved</button>
        </div>
      )}
      {showStatusBar && (
        <div className={`fleet-source-editor-status fleet-source-editor-status-${sourceConnectionNotice && status !== 'error' ? 'dirty' : status}`}>
          {writeHeld
            ? <button type="button" onPointerDown={stopEventPropagation} onClick={() => flushWriteRef.current?.()} title="Send for a build (Cmd-S)">{statusText} · send</button>
            : <span role={status === 'error' ? 'alert' : 'status'}>{status === 'error' ? statusText : sourceConnectionNotice || (status === 'ready' || status === 'synced' ? '' : statusText)}</span>}
        </div>
      )}
      {apart && deckAnchor?.line && editorLines && (
        <div className="fleet-source-editor-rejoin" onPointerDown={stopEventPropagation}>
          <button type="button" onClick={() => scrollEditorToLine(deckAnchor.line!)} title="Scroll the editor to where the document is">
            {deckAnchor.line < editorLines.first ? '↑' : '↓'} {rejoinTitle}
          </button>
          <button type="button" onClick={() => showLineInDocument(editorLines.cursor)} title="Move the document to the editor's cursor" aria-label="Move the document to the editor's cursor">⇱</button>
        </div>
      )}
      {/* The conflict notice takes the same corner; it is answered first. */}
      {outlineSelection && doc?.projectName && !(currentFileConflicted && notice) && (
        <div className="fleet-source-editor-extract" onPointerDown={stopEventPropagation}>
          <button type="button" title="Extract the selected passage to an outline you can open at a chosen depth"
            onClick={() => {
              const bounds = editor.getShapePageBounds(shape.id)
              if (!bounds) return
              const status = document.createElement('span')
              void extractToOutline(editor, doc.projectName, fileRef.current, outlineSpanLines(outlineSelection), bounds, status)
                .then(id => { if (!id) setOutlineExtractError(status.textContent || 'Extract to outline failed') })
            }}>Extract to outline</button>
          {outlineExtractError && <span role="alert">{outlineExtractError}</span>}
        </div>
      )}
      <div className="fleet-source-editor-body">
        {showFacebar && (
          <div className="fleet-source-editor-facebar" onPointerDown={stopEventPropagation}>
            <div className="fleet-source-editor-faces" role="tablist" aria-label="Editor face">
              {(['raw', 'outline'] as const).map(face => (
                <button
                  key={face}
                  type="button"
                  role="tab"
                  aria-selected={qmdFace === face}
                  className={`fleet-source-editor-face-btn${qmdFace === face ? ' is-active' : ''}`}
                  onClick={() => switchQmdFace(face)}
                >
                  {face === 'raw' ? 'Raw' : 'Outline'}
                </button>
              ))}
              {isQmd && <details className="fleet-source-editor-reading-options">
                <summary title="More reading options">⋯</summary>
                <button type="button" onClick={event => {
                  event.currentTarget.closest('details')?.removeAttribute('open')
                  switchQmdFace('preview')
                }}>
                  Read-only preview
                </button>
              </details>}
            </div>
            {qmdFace === 'outline' && (
              <>
                {isPaper && (paperSections.length > 0 || paperScope) && <select
                  aria-label="Scope" value={paperScope} style={{ maxWidth: 'min(12em, 35%)' }}
                  onChange={event => {
                    const scope = event.target.value
                    if (cmViewRef.current) showPaperOutline(cmViewRef.current, defaultOutlineDepth(file, scope), scope)
                  }}>
                  <option value="">Whole file</option>
                  {paperSections.map(section => <option key={section.value} value={section.value}>
                    {section.rank === 2 ? '　' : ''}{section.title}
                  </option>)}
                </select>}
                {isQmd && trackFocus !== null && (
                  <div className="fleet-source-editor-depths" role="group" aria-label="Editing focus">
                    {(['both', 'prose', 'slides'] as const).map(focus => (
                      <button type="button" key={focus} aria-pressed={trackFocus === focus}
                        className={`fleet-source-editor-depth-btn${trackFocus === focus ? ' is-active' : ''}`}
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => { if (cmViewRef.current) chooseTrackFocus(cmViewRef.current, focus) }}>
                        {{ both: 'Both', prose: 'Prose', slides: 'Slides' }[focus]}
                      </button>
                    ))}
                  </div>
                )}
                {isQmd && <button type="button" className={`fleet-source-editor-notes-btn${previewPictures ? ' is-active' : ''}`}
                  aria-pressed={previewPictures} onClick={() => setPreviewPictures(value => !value)}>
                  Pictures
                </button>}
                <div className="fleet-source-editor-depths" role="group" aria-label="Outline depth">
                  {(isPaper ? paperDepths : [
                    [1, '1', '1: Sections'],
                    [2, '2', '2: Slides'],
                    [3, '3', '3: Top bullets'],
                    [4, '4', '4: Sub-bullets'],
                  ] as const).map(([d, label, tip]) => (
                    <button
                      key={d}
                      type="button"
                      className={`fleet-source-editor-depth-btn${outlineDepth === d ? ' is-active' : ''}`}
                      aria-pressed={outlineDepth === d}
                      title={tip}
                      onClick={() => changeOutlineDepth(d)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {isQmd && <button type="button" className={`fleet-source-editor-notes-btn${previewNotes ? ' is-active' : ''}`}
                  aria-pressed={previewNotes} onClick={() => {
                    const next = !previewNotes
                    setPreviewNotes(next)
                    const view = cmViewRef.current
                    if (view) foldToDepth(view, outlineDepth, { separateNotes: true, showNotes: next })
                  }}>
                  Notes
                </button>}
                {isQmd && doc?.format === 'slides' && <button
                  type="button"
                  className="fleet-source-editor-lib-btn"
                  title="Drag onto canvas to place a Library panel, or click to open"
                  aria-label="Deck library"
                  onPointerDown={handleLibraryIconPointerDown}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                    <rect x="2" y="3.5" width="8.5" height="9.5" rx="1.3" fill="none" stroke="currentColor" strokeWidth="1.3" />
                    <path d="M5.5 2h7.2A1.3 1.3 0 0 1 14 3.3v8.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                  </svg>
                  <span>Library</span>
                </button>}
              </>
            )}
            {qmdFace === 'preview' && (
              <>
                <div className="fleet-source-editor-depths" role="group" aria-label="Preview depth">
                  {([
                    [1, '1', '1: Sections'],
                    [2, '2', '2: Slides'],
                    [3, '3', '3: Main beats'],
                    [4, '4', '4: Sub-bullets'],
                  ] as const).map(([d, label, tip]) => (
                    <button
                      key={d}
                      type="button"
                      className={`fleet-source-editor-depth-btn${previewDepth === d ? ' is-active' : ''}`}
                      aria-pressed={previewDepth === d}
                      title={tip}
                      onClick={() => setPreviewDepth(d)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className={`fleet-source-editor-notes-btn${previewNotes ? ' is-active' : ''}`}
                  aria-pressed={previewNotes}
                  title="Show speaker notes and .discussion provenance under slides"
                  onClick={() => setPreviewNotes(prev => !prev)}
                >
                  Notes
                </button>
                <button
                  type="button"
                  className={`fleet-source-editor-notes-btn${previewPictures ? ' is-active' : ''}`}
                  aria-pressed={previewPictures}
                  title="Show each slide's picture under its title; click a picture to go to that slide"
                  onClick={() => setPreviewPictures(prev => !prev)}
                >
                  Pictures
                </button>
              </>
            )}
          </div>
        )}
        <div
          className={`fleet-source-editor-split${secondaryFile && sourceSplit ? ' fleet-source-editor-split-active' : ''}`}
          style={showFacebar && qmdFace === 'preview' ? { display: 'none' } : undefined}
        >
          {followMarks && !currentFileConflicted && (
            <div className="source-review" role="group" aria-label="Review" onWheel={stopEventPropagation}
              onKeyDown={stopEventPropagation} onPointerDown={stopEventPropagation}>
              <div className="source-review-nav">
                <button type="button" aria-label="Previous highlight" disabled={!feedback?.total}
                  onClick={() => { if (cmViewRef.current) stepReview(cmViewRef.current, -1) }}>‹ Previous</button>
                <span>{feedback?.position ? feedback.position + ' of ' + feedback.total :
                  feedback?.total === 1 ? '1 item' : (feedback?.total ?? 0) + ' items'}</span>
                <button type="button" aria-label="Next highlight" disabled={!feedback?.total}
                  onClick={() => { if (cmViewRef.current) stepReview(cmViewRef.current, 1) }}>Next ›</button>
                {canCheck && <button type="button" aria-pressed={prose}
                  onClick={() => setProse(value => !value)}>Check prose</button>}
              </div>
              <div className="source-review-feedback">
                <div role="status" key={feedback?.position}>{unmatched || feedback?.note || (canCheck && prose && (feedback?.reason || proseStatus))}</div>
                {!unmatched && canCheck && prose && feedback?.reason && <button type="button" aria-label="Dismiss suggestion"
                  onClick={() => {
                    cmViewRef.current?.dispatch({ effects: dismissProse.of(null) })
                    setProseStatus('')
                  }}>Dismiss</button>}
              </div>
            </div>
          )}
          <div
            ref={cmHostRef}
            className="fleet-source-editor-cm fleet-source-editor-pane"
            style={{ order: primaryOnTop ? 0 : 2 }}
          />
          {secondaryFile && sourceSplit && (
            <>
              <div className="fleet-source-editor-seam" aria-hidden="true" style={{ order: 1 }}>
                <span>{basename(sourceSplit.beforeFile)}</span>
                <div />
                <span>{basename(sourceSplit.afterFile)}</span>
              </div>
              <div
                ref={secondaryCmHostRef}
                className="fleet-source-editor-cm fleet-source-editor-pane"
                style={{ order: primaryOnTop ? 2 : 0 }}
              />
            </>
          )}
        </div>
        {showFacebar && qmdFace === 'preview' && (
          <DeckOutlinePreviewFace
            projectName={doc?.projectName || ''}
            sourceFile={file}
            source={previewSourceText || fullSourceRef.current}
            editorState={cmViewRef.current?.state ?? null}
            depth={previewDepth}
            showNotes={previewNotes}
            showPictures={previewPictures}
            activeLine={previewActiveLine}
            writable={isWritablePane}
            onEscape={line => switchQmdFace(prevEditFace, { line })}
            onEnterEditAtLine={(line, reqDepth) => {
              if (reqDepth === 'raw') switchQmdFace('raw', { line })
              else switchQmdFace('outline', { line, outlineDepth: reqDepth })
            }}
            onToggleLockLine={handleToggleLockFromPreview}
            onJumpToDeckLine={line => showLineInDocument(line)}
          />
        )}
        {lockNotice && (
          <div className="fleet-source-editor-lock-notice" role="status" onPointerDown={stopEventPropagation}>
            {lockNotice}
          </div>
        )}
	      </div>
    </div>
  )
}
