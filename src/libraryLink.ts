import type { Editor, TLShapeId } from 'tldraw'
import { libraryLinkTarget, type LibraryLinkTarget } from '../shared/library-link.mjs'
import { FLEET_TOOL_DIMS } from './shapes/fleet-panel-registry'
import { sendCanvasPageShapesToBack } from './shapes/document-pages'
import { createHudPanel, createFleetShape, getDocumentPageBounds, isMyFleetShape } from './shapes/fleet-utils'
import { hudOrigins, panelPreview } from './shapes/fleet-placement'
import { getHudEditor, getMainEditor, dispatchFleetHudToggle } from './wm/editor-host-bridge'
import { isFleetHudHidden } from './wm/fleet-hud-state'

export type { LibraryLinkTarget }

export interface LibraryFocusRequest {
  project: string
  file: string
  itemId: string
  ts: number
}

let pendingFocus: LibraryFocusRequest | null = null
let lastFocusedChatTextarea: HTMLTextAreaElement | null = null

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (event) => {
    const target = event.target
    if (target instanceof HTMLTextAreaElement && target.closest('.fleet-chat-shape')) {
      lastFocusedChatTextarea = target
    }
  }, true)
}

export function consumePendingLibraryFocus(project: string, file: string): LibraryFocusRequest | null {
  if (!pendingFocus) return null
  if (Date.now() - pendingFocus.ts > 30_000) {
    pendingFocus = null
    return null
  }
  const cleanFile = file.replace(/^\.\//, '')
  if (pendingFocus.project === project && pendingFocus.file === cleanFile) {
    const hit = pendingFocus
    pendingFocus = null
    return hit
  }
  return null
}

function currentProjectFromPage(): string {
  try {
    return new URL(window.location.href).searchParams.get('project') || ''
  } catch {
    return ''
  }
}

function revealIfOffscreen(ed: Editor, id: string | null) {
  if (!id) return
  const check = () => {
    if (ed.isDisposed) return
    const b = ed.getShapePageBounds(id as TLShapeId)
    const vp = ed.getViewportPageBounds?.()
    if (!b || !vp) return
    // Reveal whenever the panel's center is outside the visible margin, not only
    // when zero pixels overlap (a peeking edge still hides its controls).
    const padX = Math.min(120, vp.width * 0.2)
    const padY = Math.min(120, vp.height * 0.2)
    const centeredEnough =
      b.midX >= vp.minX + padX && b.midX <= vp.maxX - padX &&
      b.midY >= vp.minY + padY && b.midY <= vp.maxY - padY
    if (!centeredEnough) {
      ed.centerOnPoint?.({ x: b.midX, y: b.midY }, { animation: { duration: 150 } })
    }
  }
  check()
  window.setTimeout(check, 250)
}

function ensureLibraryPanelOnScreen(ed: Editor, id: string | null) {
  if (!id || typeof document === 'undefined') return
  let userMoved = false
  const adjust = (strict: boolean) => {
    if (ed.isDisposed || userMoved) return
    const shape = ed.getShape(id as TLShapeId)
    if (!shape) return
    const el = document.querySelector<HTMLElement>('.fleet-deck-library:not(.fleet-hud-chrome-context)')
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width < 40 || rect.height < 40) return
    const vw = window.innerWidth
    const vh = window.innerHeight
    const minLeft = strict ? 64 : 16
    const maxRight = vw - 16
    const minTop = strict ? 48 : 16
    const maxBottom = vh - 16
    const visible =
      rect.left >= minLeft && rect.right <= maxRight &&
      rect.top >= minTop && rect.bottom <= maxBottom
    if (visible) return
    const targetLeft = Math.max(64, Math.min(vw - rect.width - 16, (vw - rect.width) / 2))
    const targetTop = Math.max(48, Math.min(vh - rect.height - 16, (vh - rect.height) / 2))
    const props = shape.props as { w?: number; h?: number }
    const scaleX = props.w ? rect.width / props.w : 1
    const scaleY = props.h ? rect.height / props.h : 1
    const dx = (targetLeft - rect.left) / (scaleX || 1)
    const dy = (targetTop - rect.top) / (scaleY || 1)
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return
    ed.updateShape({
      id: shape.id,
      type: shape.type,
      x: shape.x + dx,
      y: shape.y + dy,
    } as Parameters<typeof ed.updateShape>[0])
  }
  const onPointerDown = () => { userMoved = true }
  window.addEventListener('pointerdown', onPointerDown, { once: true, capture: true })
  window.setTimeout(() => window.removeEventListener('pointerdown', onPointerDown, { capture: true }), 1000)
  window.requestAnimationFrame(() => window.requestAnimationFrame(() => adjust(true)))
  window.setTimeout(() => adjust(true), 350)
  window.setTimeout(() => adjust(false), 850)
}

export function openLibrary(target: LibraryLinkTarget): boolean {
  const hostProject = currentProjectFromPage()
  const sourceProject = hostProject && target.project === hostProject ? '' : target.project
  const sourceFile = target.file.replace(/^\.\//, '')
  if (target.itemId) {
    pendingFocus = { project: target.project, file: sourceFile, itemId: target.itemId, ts: Date.now() }
  }
  const mainEditor = getMainEditor()
  const hudEditor = getHudEditor()
  const searchEditors = [mainEditor, hudEditor].filter(Boolean)
  for (const ed of searchEditors) {
    if (!ed) continue
    const existing = ed.getCurrentPageShapes().find(
      s => String(s.type) === 'fleet-deck-library' && isMyFleetShape(s),
    )
    if (existing) {
      if (isFleetHudHidden() && hudEditor) dispatchFleetHudToggle({ expanded: true })
      ed.updateShape({
        id: existing.id,
        type: 'fleet-deck-library',
        props: { ...(existing.props as Record<string, unknown>), sourceProject, sourceFile, sourceRevision: '' },
      } as Parameters<typeof ed.updateShape>[0])
      if (mainEditor) sendCanvasPageShapesToBack(mainEditor)
      ed.bringToFront([existing.id])
      // Shift the panel itself into view rather than panning the locked HUD overlay camera.
      if (hudEditor || (mainEditor && hudOrigins(mainEditor))) {
        ensureLibraryPanelOnScreen(ed, existing.id)
      } else {
        revealIfOffscreen(ed, existing.id)
      }
      if (target.itemId) {
        window.dispatchEvent(new CustomEvent('tlda-library-focus', { detail: { project: target.project, file: sourceFile, itemId: target.itemId } }))
      }
      return true
    }
  }
  const dims = FLEET_TOOL_DIMS['fleet-deck-library'] || { w: 480, h: 540 }
  const nextProps = { sourceProject, sourceFile, sourceRevision: '', layout: 'tiles', showNotes: true, query: '' }
  if (mainEditor && hudEditor) {
    if (isFleetHudHidden()) dispatchFleetHudToggle({ expanded: true })
    const center = {
      x: Math.max(dims.w / 2 + 64, Math.min(window.innerWidth - dims.w / 2 - 24, window.innerWidth / 2)),
      y: Math.max(dims.h / 2 + 48, Math.min(window.innerHeight - dims.h / 2 - 24, window.innerHeight / 2)),
    }
    // createHudPanel and panelPreview must receive mainEditor so FleetHUD's
    // placeFirstPanel/HUD_FIRST_PANEL_EVENT listener matches (editor === mainEditor).
    void createHudPanel(mainEditor, 'fleet-deck-library', panelPreview(mainEditor, center, dims), nextProps)
      .then(id => ensureLibraryPanelOnScreen(mainEditor, id))
  } else if (mainEditor) {
    if (isFleetHudHidden()) dispatchFleetHudToggle({ expanded: true })
    const vp = mainEditor.getViewportPageBounds?.()
    const x = vp ? vp.x + 24 : 24
    const y = vp ? vp.y + 48 : 48
    void createFleetShape(mainEditor, 'fleet-deck-library', x, y, { w: dims.w, h: dims.h, ...nextProps }).then(id => revealIfOffscreen(mainEditor, id))
  } else {
    return false
  }
  if (target.itemId) {
    window.dispatchEvent(new CustomEvent('tlda-library-focus', { detail: { project: target.project, file: sourceFile, itemId: target.itemId } }))
  }
  return true
}

/** Open a `/?project=...&library=...#<id>` link in place without leaving the page. */
export function openLibraryLink(href: string): boolean {
  const target = libraryLinkTarget(href, window.location.href)
  if (!target) return false
  return openLibrary(target)
}

let openedLibraryFromLocation = false
/** On initial `/?project=...&library=...[#id]` load, wait briefly for HUD/camera mount and open Library. */
export async function openLibraryFromLocation() {
  const target = libraryLinkTarget(window.location.href, window.location.href)
  if (!target || openedLibraryFromLocation) return
  openedLibraryFromLocation = true
  if (await whenCanvasReady()) openLibrary(target)
}

/** Whether the canvas, with the document and the reader's panels on it, came up in ten seconds. */
export async function whenCanvasReady() {
  const started = Date.now()
  let mainReadyAt = 0
  while (Date.now() - started < 10_000) {
    const main = getMainEditor()
    if (main && !mainReadyAt) mainReadyAt = Date.now()
    const hud = getHudEditor()
    const hasDoc = Boolean(main && getDocumentPageBounds(main))
    const cameraRestored = Boolean((window as Window & { __tldaCameraRestoredAt?: number }).__tldaCameraRestoredAt)
    if (main && hud && (hasDoc || cameraRestored || Date.now() - mainReadyAt > 3_000)) return true
    if (main && !hud && Date.now() - mainReadyAt > 4_000) return true
    await new Promise(resolve => window.setTimeout(resolve, 150))
  }
  return false
}

/**
 * Insert a clickable reference into the active/visible chat composer draft
 * WITHOUT sending automatically, and always copy to clipboard as fallback.
 */
export async function insertTextIntoOpenChatComposer(text: string): Promise<{ inserted: boolean; copied: boolean }> {
  const value = String(text || '').trim()
  if (!value) return { inserted: false, copied: false }
  let copied = false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      copied = true
    }
  } catch {
    // Headless or unfocused documents may deny clipboard writes.
  }

  const candidate = (lastFocusedChatTextarea && document.contains(lastFocusedChatTextarea) && lastFocusedChatTextarea)
    || Array.from(document.querySelectorAll<HTMLTextAreaElement>('.fleet-chat-shape textarea')).find(el => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && !el.disabled && !el.readOnly
    })
    || null

  if (!candidate) return { inserted: false, copied }
  const current = candidate.value || ''
  const sep = current && !/\s$/.test(current) ? '\n' : ''
  const next = `${current}${sep}${value}`
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  if (setter) setter.call(candidate, next)
  else candidate.value = next
  candidate.dispatchEvent(new Event('input', { bubbles: true }))
  candidate.focus()
  try {
    candidate.setSelectionRange(next.length, next.length)
  } catch {
    // Ignore selection errors on non-focusable inputs.
  }
  return { inserted: true, copied }
}
