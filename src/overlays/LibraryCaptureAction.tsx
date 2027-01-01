/**
 * Reverse Library capture (`Select region or native objects -> Save to Library
 * & Copy Reference`), without any floating capsule over the selection.
 *
 *   - Saving a selection lives at the end of the quick-actions strip
 *     (`LibrarySaveQuickAction`), beside Undo/Delete/Duplicate, shown only
 *     while a capturable selection stands; it asks this overlay to save via
 *     the `tlda-library-capture-save` event.
 *   - Supports dragging a clipped region over document/PDF pages + overlaid ink
 *     (triggered from ProjectTab, Alt+Shift+L, or
 *     the `tlda-library-capture-region` event).
 *   - Supports reopening saved editable captures onto the canvas via
 *     `tlda-library-capture-reopen` so edits save as immutable v<N+1>.
 */

import { useCallback, useContext, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { stopEventPropagation, TldrawUiButtonIcon, TldrawUiMenuItem, useEditor, useValue } from 'tldraw'
import type { LibraryCaptureBounds, LibraryCaptureItem } from '../../shared/library-capture.mjs'
import { ProjectContext } from '../PanelContext'
import { recognizeAvailable, recognizeShapes } from '../handwritingRecognize'
import {
  attachLibraryTranscription,
  copyLibraryReference,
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

  const runCapture = useCallback(
    async (opts: { region?: LibraryCaptureBounds | null } = {}) => {
      if (!projectName || busy) return
      setBusy(true)
      setErrorMsg(null)
      setSavedNotice(null)
      // Handwriting saved here is read afterwards, in the background. The
      // selection is snapshotted now because the save must never wait for it.
      const drawIds = opts.region ? [] : getCapturableSelectedShapes(editor)
        .filter(shape => shape.type === 'draw')
        .map(shape => shape.id)
      try {
        const saved = await saveCanvasCaptureToLibrary(editor, {
          project: projectName,
          region: opts.region || null,
        })
        const status = `Saved “${saved.title}” v${saved.version}`
        setSavedNotice({ item: saved, status })
        scheduleDismiss(12000)
        if (drawIds.length) {
          void (async () => {
            try {
              if (!(await recognizeAvailable())) return
              const latex = await recognizeShapes(editor, drawIds)
              if (!latex) return
              await attachLibraryTranscription(projectName, saved.itemId, latex)
              window.dispatchEvent(new CustomEvent('tlda-library-capture-saved', { detail: { project: projectName } }))
            } catch { /* reading never fails the save */ }
          })()
        }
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

  // The strip's Save icon asks for a save of the current selection.
  useEffect(() => {
    const onSave = () => { void runCapture() }
    window.addEventListener('tlda-library-capture-save', onSave)
    return () => window.removeEventListener('tlda-library-capture-save', onSave)
  }, [runCapture])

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
  if (!regionMode && !savedNotice && !errorMsg) return null

  return createPortal(
    <div className={isDarkMode ? 'tlda-lib-cap-portal tl-theme__dark' : 'tlda-lib-cap-portal'}>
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
            <span className="tlda-lib-cap-toast-text--full">{errorMsg || savedNotice?.status}</span>
            <span className="tlda-lib-cap-toast-text--short">{errorMsg || 'Saved'}</span>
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
                  className="tlda-lib-cap-btn tlda-lib-cap-btn--wide-only"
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

/**
 * Save, at the end of the quick-actions strip beside Undo, Delete and
 * Duplicate. Shown only while a capturable selection stands in an idle
 * select/browse state, so nothing above it in the strip ever moves.
 */
export function LibrarySaveQuickAction() {
  const editor = useEditor()
  const doc = useContext(ProjectContext)
  const canSave = useValue('library-save-quick-action', () => {
    if (!editor.isIn('select.idle') && !editor.isIn('browse.idle')) return false
    return getCapturableSelectedShapes(editor).length > 0
  }, [editor])
  if (!doc?.projectName || !canSave) return null
  return (
    <TldrawUiMenuItem
      id="library-save"
      label="Save to Library and copy a link"
      icon="bookmark"
      onSelect={() => { window.dispatchEvent(new Event('tlda-library-capture-save')) }}
    />
  )
}

/**
 * The same short row on a phone, where the toolbar itself stays hidden:
 * Undo, Delete, Duplicate and Save, flat along the bottom while something
 * is selected, and gone when nothing is. CSS confines it to phone mode.
 */
export function PhoneSelectionRow() {
  const editor = useEditor()
  const doc = useContext(ProjectContext)
  // The edge arrow and the saved line lift clear while this row is showing.
  useEffect(() => () => document.body.classList.remove('phone-selection-row-visible'), [])
  const state = useValue('phone-selection-row', () => {
    const idle = editor.isIn('select.idle') || editor.isIn('browse.idle')
    const selected = idle ? editor.getSelectedShapeIds() : []
    return {
      show: selected.length > 0,
      canSave: idle && getCapturableSelectedShapes(editor).length > 0,
      canUndo: editor.getCanUndo(),
    }
  }, [editor])
  useEffect(() => {
    document.body.classList.toggle('phone-selection-row-visible', state.show)
  }, [state.show])
  if (!state.show) return null
  const selectedIds = () => editor.getSelectedShapeIds()
  const item = (label: string, icon: string, onPress: () => void, disabled = false) => (
    <button key={label} type="button" className="tlda-phone-selection-row__btn" title={label} aria-label={label}
      disabled={disabled}
      onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
      onClick={event => { event.stopPropagation(); onPress() }}>
      <TldrawUiButtonIcon icon={icon as never} />
    </button>
  )
  return (
    <div className="tlda-phone-selection-row" role="toolbar" aria-label="Selection actions"
      onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}>
      {item('Undo', 'undo', () => editor.undo(), !state.canUndo)}
      {item('Delete', 'trash', () => editor.deleteShapes(selectedIds()))}
      {item('Duplicate', 'duplicate', () => editor.duplicateShapes(selectedIds()))}
      {doc?.projectName && state.canSave && item('Save to Library and copy a link', 'bookmark',
        () => window.dispatchEvent(new Event('tlda-library-capture-save')))}
    </div>
  )
}
