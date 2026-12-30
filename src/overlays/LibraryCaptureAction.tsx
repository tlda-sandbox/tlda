/**
 * Subtle authoring-canvas overlay for reverse Library capture
 * (`Select region or native objects -> Save to Library & Copy Reference`).
 *
 * Visual & stillness principles:
 *   - Zero persistent chrome when nothing capturable is selected and region mode is off.
 *   - When native shapes/frames are selected, floats a single quiet capsule below
 *     the selection box (offset cleanly from RecognizeButton when both apply).
 *   - Supports dragging a clipped region over document/PDF pages + overlaid ink
 *     (triggered from ProjectTab, the capsule's region icon, Alt+Shift+L, or
 *     the `tlda-library-capture-region` event).
 *   - Supports reopening saved editable captures onto the canvas via
 *     `tlda-library-capture-reopen` so edits save as immutable v<N+1>.
 */

import { useCallback, useContext, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { stopEventPropagation, useEditor, useValue } from 'tldraw'
import type { LibraryCaptureBounds, LibraryCaptureItem } from '../../shared/library-capture.mjs'
import { ProjectContext } from '../PanelContext'
import { canRecognize } from '../handwritingRecognize'
import {
  copyLibraryReference,
  detectReopenedOrigin,
  getCapturableSelectedShapes,
  insertLibraryReferenceIntoChat,
  insertLibraryReferenceIntoDocument,
  reopenLibraryCaptureOnCanvas,
  saveCanvasCaptureToLibrary,
} from '../libraryCaptureClient'
import './LibraryCaptureAction.css'

interface DragBox {
  startX: number
  startY: number
  curX: number
  curY: number
}

export function LibraryCaptureAction() {
  const editor = useEditor()
  const doc = useContext(ProjectContext)
  const projectName = doc?.projectName || ''

  const [busy, setBusy] = useState(false)
  const [regionMode, setRegionMode] = useState(false)
  const [dragBox, setDragBox] = useState<DragBox | null>(null)
  const [savedNotice, setSavedNotice] = useState<{
    item: LibraryCaptureItem
    status: string
  } | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const dismissTimerRef = useRef<number | null>(null)

  const scheduleDismiss = useCallback((ms = 12000) => {
    if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current)
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = null
      setSavedNotice(null)
      setErrorMsg(null)
    }, ms)
  }, [])

  useEffect(() => () => {
    if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current)
  }, [])

  const isDarkMode = useValue('library-capture-dark-mode', () => editor.user.getIsDarkMode(), [editor])

  const selectionState = useValue(
    'library-capture-selection',
    () => {
      // UI stillness: hide floating selection pill during active drag/resize/brush,
      // while allowing both select.idle and browse.idle selections (desktop & iPad).
      if (!editor.isIn('select.idle') && !editor.isIn('browse.idle')) return null
      const shapes = getCapturableSelectedShapes(editor)
      if (!shapes.length) return null
      const bounds = editor.getSelectionRotatedPageBounds()
      if (!bounds) return null
      const origin = detectReopenedOrigin(shapes)
      const hasRecognize = canRecognize(editor)
      const anchor = editor.pageToScreen({
        x: (bounds.minX + bounds.maxX) / 2,
        y: bounds.maxY,
      })
      return {
        count: shapes.length,
        origin,
        hasRecognize,
        x: anchor.x,
        y: anchor.y,
      }
    },
    [editor],
  )

  const runCapture = useCallback(
    async (opts: { region?: LibraryCaptureBounds | null } = {}) => {
      if (!projectName || busy) return
      setBusy(true)
      setErrorMsg(null)
      setSavedNotice(null)
      try {
        const saved = await saveCanvasCaptureToLibrary(editor, {
          project: projectName,
          region: opts.region || null,
        })
        const status = `Saved “${saved.title}” v${saved.version}`
        setSavedNotice({ item: saved, status })
        scheduleDismiss(12000)
        void copyLibraryReference(saved.chatReference).then(copied => {
          if (!copied) return
          setSavedNotice(current => current?.item === saved && current.status === status
            ? { item: saved, status: `${status} · Reference copied` }
            : current)
        })
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
        scheduleDismiss(6000)
      } finally {
        setBusy(false)
      }
    },
    [editor, projectName, busy, scheduleDismiss],
  )

  // Listen for region-capture trigger, reopen trigger, and Alt+Shift+L shortcut
  useEffect(() => {
    const onStartRegion = () => {
      setErrorMsg(null)
      setRegionMode(true)
    }
    const onReopen = (event: Event) => {
      const detail = (event as CustomEvent<{ project?: string; itemId?: string; libraryFile?: string }>).detail
      if (!detail?.itemId) return
      const targetProject = detail.project || projectName
      if (!targetProject || (projectName && targetProject !== projectName)) return
      setErrorMsg(null)
      void reopenLibraryCaptureOnCanvas(editor, targetProject, detail.itemId, detail.libraryFile || '')
        .then(({ item }) => {
          setSavedNotice({
            item,
            status: `Reopened “${item.title}” v${item.version} — edit and save to create v${item.version + 1}`,
          })
          scheduleDismiss(8000)
        })
        .catch(err => {
          setErrorMsg(err instanceof Error ? err.message : String(err))
          scheduleDismiss(6000)
        })
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && regionMode) {
        event.preventDefault()
        setRegionMode(false)
        setDragBox(null)
        return
      }
      if (event.altKey && event.shiftKey && event.key.toLowerCase() === 'l') {
        const tag = (event.target as HTMLElement | null)?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (event.target as HTMLElement | null)?.isContentEditable) return
        event.preventDefault()
        setRegionMode(prev => !prev)
        setDragBox(null)
      }
    }
    window.addEventListener('tlda-library-capture-region', onStartRegion)
    window.addEventListener('tlda-library-capture-reopen', onReopen)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('tlda-library-capture-region', onStartRegion)
      window.removeEventListener('tlda-library-capture-reopen', onReopen)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [editor, projectName, regionMode, scheduleDismiss])

  const handleRegionPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragBox({ startX: e.clientX, startY: e.clientY, curX: e.clientX, curY: e.clientY })
  }, [])

  const handleRegionPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if (!dragBox) return
    setDragBox(prev => prev ? { ...prev, curX: e.clientX, curY: e.clientY } : null)
  }, [dragBox])

  const handleRegionPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if (!dragBox) return
    const x0 = Math.min(dragBox.startX, e.clientX)
    const y0 = Math.min(dragBox.startY, e.clientY)
    const x1 = Math.max(dragBox.startX, e.clientX)
    const y1 = Math.max(dragBox.startY, e.clientY)
    setDragBox(null)
    setRegionMode(false)
    if (x1 - x0 < 8 || y1 - y0 < 8) return
    const p0 = editor.screenToPage({ x: x0, y: y0 })
    const p1 = editor.screenToPage({ x: x1, y: y1 })
    const region: LibraryCaptureBounds = {
      x: Math.min(p0.x, p1.x),
      y: Math.min(p0.y, p1.y),
      w: Math.max(1, Math.abs(p1.x - p0.x)),
      h: Math.max(1, Math.abs(p1.y - p0.y)),
    }
    void runCapture({ region })
  }, [dragBox, editor, runCapture])

  const handleInsertDoc = useCallback(async () => {
    if (!savedNotice || !projectName) return
    const { item } = savedNotice
    const res = await insertLibraryReferenceIntoDocument(projectName, item.assetPath, item.title)
    setSavedNotice({
      item,
      status: res.inserted
        ? `Inserted “${item.title}” v${item.version} at cursor`
        : `Copied Markdown image reference for “${item.title}”`,
    })
    scheduleDismiss(6000)
  }, [savedNotice, projectName, scheduleDismiss])

  const handlePullChat = useCallback(async () => {
    if (!savedNotice) return
    const { item } = savedNotice
    const result = await insertLibraryReferenceIntoChat(item.chatReference)
    const status = result === 'inserted'
      ? `Placed “${item.title}” v${item.version} in chat composer`
      : result === 'copied'
        ? `Copied chat reference for “${item.title}”`
        : `Could not copy chat reference for “${item.title}”`
    setSavedNotice({
      item,
      status,
    })
    scheduleDismiss(6000)
  }, [savedNotice, scheduleDismiss])

  const handleReopenSaved = useCallback(async () => {
    if (!savedNotice || !projectName) return
    const { item } = savedNotice
    try {
      await reopenLibraryCaptureOnCanvas(editor, projectName, item.itemId, item.libraryFile)
      setSavedNotice({
        item,
        status: `Reopened “${item.title}” v${item.version} — edit and save as v${item.version + 1}`,
      })
      scheduleDismiss(8000)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
      scheduleDismiss(6000)
    }
  }, [editor, projectName, savedNotice, scheduleDismiss])

  if (!projectName || typeof document === 'undefined') return null

  const saveLabel = busy
    ? 'Saving…'
    : selectionState?.origin?.version
      ? `Save v${selectionState.origin.version + 1} & Copy`
      : 'Save to Library & Copy'

  const pillLeft = selectionState
    ? Math.max(140, Math.min((typeof window !== 'undefined' ? window.innerWidth : 1200) - 140, selectionState.x))
    : 0
  const pillTop = selectionState
    ? Math.max(16, Math.min((typeof window !== 'undefined' ? window.innerHeight : 800) - 48, selectionState.y + (selectionState.hasRecognize ? 44 : 10)))
    : 0

  if (!selectionState && !regionMode && !savedNotice && !errorMsg) return null

  return createPortal(
    <div className={isDarkMode ? 'tlda-lib-cap-portal tl-theme__dark' : 'tlda-lib-cap-portal'}>
      {selectionState && !regionMode && (
        <div
          className="tlda-lib-cap-pill"
          role="toolbar"
          aria-label="Library capture actions"
          style={{
            left: `${pillLeft}px`,
            top: `${pillTop}px`,
          }}
          onPointerDown={stopEventPropagation}
          onPointerUp={stopEventPropagation}
        >
          <button
            type="button"
            className="tlda-lib-cap-btn tlda-lib-cap-btn--primary"
            disabled={busy}
            onClick={() => { void runCapture() }}
            title="Save selection to Library and copy reference"
          >
            {saveLabel}
          </button>
          <button
            type="button"
            className="tlda-lib-cap-btn tlda-lib-cap-btn--icon"
            disabled={busy}
            onClick={() => { setRegionMode(true) }}
            title="Drag a clipped region (document/PDF + ink) to save to Library"
            aria-label="Capture region to Library"
          >
            ⬚
          </button>
        </div>
      )}

      {regionMode && (
        <div
          className="tlda-lib-cap-region-scrim"
          data-region-capture-active="true"
          onPointerDown={handleRegionPointerDown}
          onPointerMove={handleRegionPointerMove}
          onPointerUp={handleRegionPointerUp}
          onPointerCancel={() => { setDragBox(null); setRegionMode(false) }}
        >
          <div
            className="tlda-lib-cap-region-banner"
            onPointerDown={stopEventPropagation}
            onPointerUp={stopEventPropagation}
          >
            <span>Drag a region to save to Library</span>
            <button
              type="button"
              className="tlda-lib-cap-btn"
              onClick={() => { setDragBox(null); setRegionMode(false) }}
            >
              Cancel
            </button>
          </div>
          {dragBox && (
            <div
              className="tlda-lib-cap-region-box"
              style={{
                left: `${Math.min(dragBox.startX, dragBox.curX)}px`,
                top: `${Math.min(dragBox.startY, dragBox.curY)}px`,
                width: `${Math.abs(dragBox.curX - dragBox.startX)}px`,
                height: `${Math.abs(dragBox.curY - dragBox.startY)}px`,
              }}
            />
          )}
        </div>
      )}

      {(savedNotice || errorMsg) && (
        <div
          className={`tlda-lib-cap-toast${errorMsg ? ' is-error' : ''}`}
          role="status"
          aria-live="polite"
          onPointerDown={stopEventPropagation}
          onPointerUp={stopEventPropagation}
        >
          <span className="tlda-lib-cap-toast-text">
            {errorMsg || savedNotice?.status}
          </span>
          {savedNotice && !errorMsg && (
            <span className="tlda-lib-cap-toast-actions">
              <button
                type="button"
                className="tlda-lib-cap-btn"
                onClick={() => { void handleInsertDoc() }}
                title="Insert Markdown image reference at source editor cursor"
              >
                Insert in doc
              </button>
              <button
                type="button"
                className="tlda-lib-cap-btn"
                onClick={() => { void handlePullChat() }}
                title="Place reference into open chat composer without auto-sending"
              >
                To chat
              </button>
              {savedNotice.item.editable && (
                <button
                  type="button"
                  className="tlda-lib-cap-btn"
                  onClick={() => { void handleReopenSaved() }}
                  title="Reopen native editable drawing on canvas"
                >
                  Reopen
                </button>
              )}
            </span>
          )}
          <button
            type="button"
            className="tlda-lib-cap-btn tlda-lib-cap-btn--close"
            aria-label="Dismiss capture status"
            onClick={() => { setSavedNotice(null); setErrorMsg(null) }}
          >
            ×
          </button>
        </div>
      )}
    </div>,
    document.body,
  )
}
