import type { Editor, TLShapeId } from 'tldraw'
import { findVersion, type ShadowVersion } from './historyStore'
import { log } from './logger'
import { RAIL_GAP } from './hooks/columnHandle'
import { TARGET_WIDTH } from './layoutConstants'
import { beginJump } from './canvasJump'
import { recordPlaceDeparture } from './placeStack'

type AppWindow = Window & { __tldaCameraRestoredAt?: number; __tldaPhoneCameraSettlingUntil?: number; __tldaPhoneCameraReadyAt?: number; __tldraw_editor__?: Editor; __shadowScrubVersion?: (version: ShadowVersion | null) => string | undefined }

/** Waits for the canvas: in a tab just opened there may be nowhere to show it yet. */
async function showOnCanvas(message: string) {
  const { showNavigateToast } = await import('./document-pages/navigateToast')
  for (let i = 0; i < 600; i++) {
    const { __tldraw_editor__: editor, __tldaCameraRestoredAt: restored } = window as AppWindow
    if (editor && restored) { showNavigateToast(editor, 'shape:none' as TLShapeId, message); return }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

let latest = 0

/**
 * Slide the view across to the old version, when the link was pressed
 * somewhere it can't be seen from: a chat off to the side, or any phone. Up and
 * down the view stays, since the two are level.
 */
async function bringIntoView({ hash }: ShadowVersion, columnId: string) {
  const handle = () => (window as AppWindow).__tldraw_editor__?.getShape(`shape:shadow-col-handle-${columnId}-shadow-${hash.slice(0, 7)}` as TLShapeId)
  // In a tab just opened, the view first goes where it was left, and a phone fits the page to it.
  const ready = () => {
    const { __tldaCameraRestoredAt: restored, __tldaPhoneCameraSettlingUntil: fitting, __tldaPhoneCameraReadyAt: fitted } = window as AppWindow
    return handle() && restored && (!fitting || fitted)
  }
  for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 50))
  const beside = handle(), editor = (window as AppWindow).__tldraw_editor__
  if (!editor || !beside) return
  const { x, w, y, h } = editor.getViewportPageBounds(), left = beside.x + RAIL_GAP
  const seen = Math.min(x + w, left + TARGET_WIDTH) - Math.max(x, left)
  if (seen >= Math.min(w, TARGET_WIDTH) / 4) return
  recordPlaceDeparture(editor)
  // Both of them where there is room, and otherwise the one asked for.
  beginJump(editor).centerOnPoint({ x: w > TARGET_WIDTH * 1.5 ? beside.x : left + TARGET_WIDTH / 2, y: y + h / 2 })
}

/**
 * Open a version beside the paper, as a link names it (shared/project-link.mjs):
 * the start of its hash or a Git tag, where it can be seen. One that can't be
 * found says so. `stay` leaves the view alone.
 */
export function openHistoryVersion(project: string, { history, historyTime }: { history: string | null; historyTime?: number | null }, showError: (message: string) => unknown = showOnCanvas, { stay = false } = {}) {
  if (!history) return
  const mine = ++latest
  // An old link has the time beside the whole hash, and needs no lookup.
  const version = historyTime && /^[0-9a-f]{40}$/i.test(history) ? Promise.resolve({ hash: history, timestamp: historyTime }) : findVersion(project, history)
  version.then(
    found => {
      if (mine !== latest) return
      const columnId = (window as AppWindow).__shadowScrubVersion?.(found)
      if (!stay && columnId) void bringIntoView(found, columnId)
    },
    error => { log.error('history', String(error?.message ?? error)); showError(error instanceof Error ? error.message : String(error)) },
  )
}
