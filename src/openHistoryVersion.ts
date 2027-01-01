import { atom, type Editor, type TLShapeId } from 'tldraw'
import { findVersion, type ShadowVersion } from './historyStore'
import { log } from './logger'
import { RAIL_GAP } from './hooks/columnHandle'
import { TARGET_WIDTH } from './layoutConstants'
import { beginJump } from './canvasJump'
import { setCameraForApp } from './appCameraMoves'
import { recordPlaceDeparture } from './placeStack'
import { cameraShowing, CARD_WIDTH, fitted, rememberEditMove, viewSettled } from './columns/fitBeside'

type AppWindow = Window & {
  __tldaCameraRestoredAt?: number
  __tldaPhoneCameraSettlingUntil?: number
  __tldaPhoneCameraReadyAt?: number
  __tldraw_editor__?: Editor
  __shadowScrubVersion?: (version: ShadowVersion | null) => string | undefined
  __openEditsColumn?: (slotId?: string | null) => string | undefined
}

/**
 * A version that has been asked for and has no column yet, or why it can't have
 * one. HistoryOpening.tsx says it where the version bar will be.
 */
export const openingVersion = atom<{ name: string; error?: string } | null>('opening version', null)

let latest = 0

/** Where the view was before a corner switch slid it across to the column it opened. */
let across: { editor: Editor; from: number; to: number; z: number } | null = null

/** The column closed: back across to the paper, unless the reader has moved since. */
export function slideBack(editor: Editor) {
  const was = across
  across = null
  if (!was || was.editor !== editor) return
  const camera = editor.getCamera()
  if (Math.abs(camera.z - was.z) > 1e-3 || Math.abs(camera.x - was.to) > 2) return
  setCameraForApp(editor, { ...camera, x: was.from })
}

/** `slotId` is for the Edits column: the edit to go to, or null for none in particular. */
async function bringHandleIntoView(handleId: TLShapeId, slotId?: string | null, comeBack = false) {
  const handle = () => (window as AppWindow).__tldraw_editor__?.getShape(handleId)
  // In a tab just opened, the view first goes where it was left, and a phone fits the page to it.
  const ready = () => {
    const { __tldaCameraRestoredAt: restored, __tldaPhoneCameraSettlingUntil: fitting, __tldaPhoneCameraReadyAt: fitted } = window as AppWindow
    return handle() && restored && (!fitting || fitted)
  }
  for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 50))
  const there = (window as AppWindow).__tldraw_editor__
  if (there) await viewSettled(there)
  await fitted()
  const beside = handle(), editor = (window as AppWindow).__tldraw_editor__
  if (!editor || !beside) return
  let targetY: number | null = null
  if (slotId && slotId !== '1') {
    const selector = `.edits-col__place[data-slot-id="${CSS.escape(slotId)}"]`
    for (let i = 0; i < 60; i++) {
      const placeEl = document.querySelector<HTMLElement>(selector)
      const colEl = placeEl?.closest<HTMLElement>('.edits-col--canvas')
      const top = placeEl ? Number.parseFloat(placeEl.style.top) : NaN
      const colTop = colEl ? Number.parseFloat(colEl.style.top) : 0
      if (Number.isFinite(top)) { targetY = (Number.isFinite(colTop) ? colTop : 0) + top + 120; break }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  const { x, w, y, h } = editor.getViewportPageBounds(), left = beside.x + RAIL_GAP
  const seen = Math.min(x + w, left + TARGET_WIDTH) - Math.max(x, left)
  const yVisible = targetY === null || (targetY >= y + 40 && targetY <= y + h - 40)
  // An edit is read whole; of an old version, whatever the zoom has room for.
  const card = slotId !== undefined && w < CARD_WIDTH ? cameraShowing(editor, { x: left + TARGET_WIDTH / 2, y: targetY ?? y + h / 2 }, CARD_WIDTH) : null
  if (seen >= Math.min(w, TARGET_WIDTH) / 4 && yVisible && !(card && card.z < editor.getCamera().z)) return
  recordPlaceDeparture(editor)
  if (card && card.z < editor.getCamera().z) { beginJump(editor).setCamera(card); return }
  // Both of them where there is room, and otherwise the one asked for.
  const to = w > TARGET_WIDTH * 1.5 ? beside.x : left + TARGET_WIDTH / 2
  if (slotId !== undefined) rememberEditMove(editor, { x: w / 2 - to, z: editor.getCamera().z })
  else if (comeBack) across = { editor, from: editor.getCamera().x, to: w / 2 - to, z: editor.getCamera().z }
  beginJump(editor).centerOnPoint({ x: to, y: targetY ?? (y + h / 2) })
}

/**
 * Slide the view across to the old version, when the link was pressed
 * somewhere it can't be seen from: a chat off to the side, or any phone. Up and
 * down the view stays, since the two are level.
 */
export async function bringIntoView({ hash }: ShadowVersion, columnId: string, comeBack = false) {
  await bringHandleIntoView(`shape:shadow-col-handle-${columnId}-shadow-${hash.slice(0, 7)}` as TLShapeId, undefined, comeBack)
}

/** Open the Edits column beside the paper (and expand a named slot when given). */
export function openEditsColumn(_project: string, edits: string | null | undefined, { stay = false, comeBack = false } = {}) {
  if (!edits) return
  const slotId = edits === '1' ? null : edits
  const columnId = (window as AppWindow).__openEditsColumn?.(slotId)
  if (!stay && columnId) void bringHandleIntoView(`shape:edits-col-handle-${columnId}` as TLShapeId, slotId, comeBack)
}

/**
 * Open a version beside the paper, as a link names it (shared/project-link.mjs):
 * the start of its hash or a Git tag, where it can be seen. One that can't be
 * found says so. `stay` leaves the view alone. Until there is a column to say
 * it, `openingVersion` says the version is being got ready.
 */
export function openHistoryVersion(project: string, { history, historyTime }: { history: string | null; historyTime?: number | null }, { stay = false } = {}) {
  if (!history) return
  const mine = ++latest
  openingVersion.set({ name: history })
  // An old link has the time beside the whole hash, and needs no lookup.
  const version = historyTime && /^[0-9a-f]{40}$/i.test(history) ? Promise.resolve({ hash: history, timestamp: historyTime }) : findVersion(project, history)
  version.then(
    found => {
      if (mine !== latest) return
      openingVersion.set(null)
      const columnId = (window as AppWindow).__shadowScrubVersion?.(found)
      if (!stay && columnId) void bringIntoView(found, columnId)
    },
    error => {
      const message = error instanceof Error ? error.message : String(error)
      log.error('history', message)
      if (mine === latest) openingVersion.set({ name: history, error: message })
    },
  )
}
