import type { Editor, TLShapePartial, TLShapeId, TLViewportId } from 'tldraw'
import { getFleetNudgeStrengthPx, getLayoutReadabilityTokens } from '../readabilityProfile'
import { fleetDocumentEdges } from '../overlays/fleet-hud-margins'
import { getRegisteredViewportLayer } from '../wm/editor-wm'
import { FLEET_HUD_RIGHT_VIEWPORT_ID, FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { isFleetHudHidden } from '../wm/fleet-hud-state'
import { pagePointToClient } from '../wm/viewport-coordinates'
import { documentPageFlowAxis, getDocumentPageBounds } from './fleet-layout-context'
import { CANONICAL_FLOW_LEAD, laneDy } from './fleet-layout-geometry'
import { currentVisibleViewportSize, fitPanelOnScreen, fitPanelOpening, FLEET_HUD_DEFAULT_TOP_PAD_PX, FLEET_HUD_VIEWPORT_FRAME_TOP_PX } from './fleet-layout-sizing'
import { fleetLayoutMarginSide, type FleetMarginSide } from './fleet-layout-wrap'
import { spatialDeckStripInView } from './document-pages'
import { isMyFleetShape } from './fleet-ownership'
import { canMatchFleetPanelSize } from './fleet-nudge-grid'
import { getDeviceId, getHumanId } from '../fleet/fleet-data.mjs'

export type PanelRect = { x: number; y: number; w: number; h: number }
type Point = { x: number; y: number }
const leftViewport = FLEET_HUD_VIEWPORT_ID as TLViewportId
const rightViewport = FLEET_HUD_RIGHT_VIEWPORT_ID as TLViewportId

export function hudOrigins(editor: Editor) {
  if (!getRegisteredViewportLayer(editor, leftViewport)) return null
  const zero = { x: 0, y: 0 }
  const left = pagePointToClient(editor, zero, leftViewport)
  const right = getRegisteredViewportLayer(editor, rightViewport)
    ? pagePointToClient(editor, zero, rightViewport) : left
  return { left, right }
}

type Origins = NonNullable<ReturnType<typeof hudOrigins>>

export function hudPanels(editor: Editor, origins: Origins) {
  return editor.getCurrentPageShapes().filter(isMyFleetShape).flatMap(shape => {
    const b = editor.getShapePageBounds(shape.id)
    if (!b) return []
    const side = fleetLayoutMarginSide(shape) ?? 'left'
    const origin = origins[side]
    return [{ shape, side, x: b.x + origin.x, y: b.y + origin.y, w: b.w, h: b.h }]
  })
}

export function panelPreview(editor: Editor, pointer: Point, { w, h }: Pick<PanelRect, 'w' | 'h'>, type?: string) {
  const free = { x: pointer.x - w / 2, y: pointer.y - h / 2, w, h }
  const origins = hudOrigins(editor)
  if (!origins) return free
  const { gap, totalH } = getLayoutReadabilityTokens(currentVisibleViewportSize() ?? editor.getViewportScreenBounds())
  const top = FLEET_HUD_DEFAULT_TOP_PAD_PX + FLEET_HUD_VIEWPORT_FRAME_TOP_PX
  const panels = hudPanels(editor, origins).map(({ shape, x, y, w, h }) => ({
    x, y, w, h, matchSize: type !== undefined && canMatchFleetPanelSize(type) && canMatchFleetPanelSize(shape.type) && shape.rotation === 0,
  }))
  return fitPanelOpening(pointer, free, panels, gap, getFleetNudgeStrengthPx(), top, top + totalH)
}

/**
 * Where a panel opened by a press goes. A drop shows its outline first, so the
 * person sees where it will land; a press shows nothing, so keep it on screen.
 */
export function panelForPress(editor: Editor, pointer: Point, size: Pick<PanelRect, 'w' | 'h'>) {
  return fitPanelOnScreen(panelPreview(editor, pointer, size), currentVisibleViewportSize() ?? editor.getViewportScreenBounds())
}

export function hudPlacement(editor: Editor, origins = hudOrigins(editor)) {
  if (!origins || documentPageFlowAxis(editor) !== 'y' || spatialDeckStripInView(editor)) return null
  const bounds = getDocumentPageBounds(editor)
  const scene = bounds && fleetDocumentEdges(editor, bounds)
  if (!scene) return null
  const screenX = (x: number) => editor.pageToScreen({ x, y: 0 }).x
  return {
    origins,
    edges: { left: screenX(scene.document.left), right: screenX(scene.document.right) },
    paperRight: screenX(scene.paperRight),
    leanLeft: scene.leanLeft === null ? null : screenX(scene.leanLeft),
  }
}

export type HudPlacement = NonNullable<ReturnType<typeof hudPlacement>>

export function panelPosition(view: HudPlacement, rect: PanelRect, side?: FleetMarginSide) {
  const margin = side ?? (rect.x + rect.w / 2 > (view.edges.left + view.edges.right) / 2 ? 'right' : 'left')
  const origin = view.origins[margin]
  return { x: rect.x - origin.x, y: rect.y - origin.y, meta: { fleetMargin: margin } }
}

// Before the first panel crosses sides the two cameras coincide. Capture that
// frame before changing membership so enabling the right viewport cannot move it.
export const HUD_PLACEMENT_EVENT = 'fleet-hud-placement'
export function rememberHudPlacement(editor: Editor, view: HudPlacement) {
  window.dispatchEvent(new CustomEvent(HUD_PLACEMENT_EVENT, { detail: { editor, view } }))
}

/** Panels are on, but there are none yet, so the HUD has no camera to place one by. */
export function isFirstPanel(editor: Editor) {
  return !isFleetHudHidden() && !hudOrigins(editor) && !!getDocumentPageBounds(editor)
    && !editor.getCurrentPageShapes().some(isMyFleetShape)
}

// The first panel starts the HUD, which would otherwise open at its default
// place, above a deck or beside a paper, and not where the panel was put. So
// the panel goes in this owner's lane, as a layout does, and the HUD is told to
// draw that spot at `rect`.
export const HUD_FIRST_PANEL_EVENT = 'fleet-hud-first-panel'
export type HudFirstPanel = { editor: Editor; origin: Point; view: HudPlacement | null }
export function placeFirstPanel(editor: Editor, rect: PanelRect) {
  const bounds = isFirstPanel(editor) ? getDocumentPageBounds(editor) : null
  if (!bounds) return null
  const page = {
    x: bounds.minLeft,
    y: bounds.minTop - CANONICAL_FLOW_LEAD + laneDy(editor, getHumanId() || '', getDeviceId() || ''),
  }
  const origin = { x: rect.x - page.x, y: rect.y - page.y }
  const view = hudPlacement(editor, { left: origin, right: origin })
  window.dispatchEvent(new CustomEvent<HudFirstPanel>(HUD_FIRST_PANEL_EVENT, { detail: { editor, origin, view } }))
  return view ? panelPosition(view, rect) : { ...page, meta: {} }
}

export function finishHudMove(editor: Editor, ids: readonly string[]) {
  const view = hudPlacement(editor)
  if (!view) return
  const moved = ids.flatMap(id => {
    const shape = editor.getShape(id as TLShapeId)
    if (!shape || !isMyFleetShape(shape)) return []
    const b = editor.getShapePageBounds(shape.id)
    if (!b) return []
    const origin = view.origins[fleetLayoutMarginSide(shape) ?? 'left']
    const next = panelPosition(view, { x: b.x + origin.x, y: b.y + origin.y, w: b.w, h: b.h })
    return next.meta.fleetMargin === shape.meta?.fleetMargin ? [] :
      [{ id: shape.id, type: shape.type, ...next, meta: { ...shape.meta, ...next.meta } } as TLShapePartial]
  })
  rememberHudPlacement(editor, view)
  if (moved.length) editor.updateShapes(moved)
}
