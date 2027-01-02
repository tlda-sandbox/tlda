import { createShapeId, type Editor, type TLShapePartial } from 'tldraw'
import { getDeviceId, getHumanId } from '../fleet/fleet-data.mjs'
import { getPref, setPref } from '../preferences'
import { getLayoutReadabilityTokens } from '../readabilityProfile'
import { PAPER_LEAN_READ_WIDTH, readingEdge, readingLeft, showBesideColumn, visiblePaperInk } from '../paperReadingWidth'
import { getVisiblePaperLeanSections, setPaperLeanVisible } from '../paperLeanVisibility'
import { currentDocumentInfo } from '../loaders/types'
import { fleetPanelDefaultProps, type FleetPanelType } from './fleet-panel-registry'
import { hudPanels, hudPlacement, panelPosition, rememberHudPlacement, type HudPlacement, type PanelRect } from './fleet-placement'
import { writePermanentGuides } from './fleet-permanent-guide-store'
import type { FleetMarginSide } from './fleet-layout-wrap'
import { forceDeleteShapes, withNewChatDefault } from './fleet-utils'
import { chatWithFilter, type FleetPillDropFilter } from './fleet-pill-drop-filter'
import { setCameraForApp } from '../appCameraMoves'
import { isPhoneViewport } from '../phoneViewport'

/** `filter` names whose chat a chat panel shows; without it a reused panel keeps its own. `props` are any others the panel is to have. */
export type SlotPanel = PanelRect & { type: FleetPanelType; side: FleetMarginSide; filter?: FleetPillDropFilter; trafficMode?: string; props?: Record<string, unknown> }
export type LayoutSlots = Record<number, SlotPanel[]>
const empty: LayoutSlots = {}
export function deviceLayouts() {
  return getPref('fleet-layout-slots')[getDeviceId()] ?? empty
}

export function storeLayout(editor: Editor, slot: number, clear = false) {
  const view = hudPlacement(editor)
  if (!view) return
  const slots = { ...deviceLayouts() }
  if (clear) delete slots[slot]
  else slots[slot] = hudPanels(editor, view.origins).map(({ shape, side, x, y, w, h }) =>
    ({ type: shape.type as FleetPanelType, side, x: x - view.edges[side], y, w, h }))
  setPref('fleet-layout-slots', { ...getPref('fleet-layout-slots'), [getDeviceId()]: slots })
}

// Only the rectangles and panel kinds come from preferences. Reuse mounted
// panels so filters, drafts, open files and editor selections stay live.
// With `own`, only those panels are the caller's to move or close; any other is
// left as it is, and used only when it already shows the chat asked for.
export function arrangePanels(editor: Editor, view: HudPlacement, panels: SlotPanel[], own?: ReadonlySet<string>): string[] {
  const userId = getHumanId(), deviceId = getDeviceId()
  if (!userId || !deviceId) return []
  const unused = hudPanels(editor, view.origins)
  const mine = (p: { shape: { id: string } }) => !own || own.has(p.shape.id)
  const updates: TLShapePartial[] = [], creates: TLShapePartial[] = []
  for (const panel of panels) {
    const { type, side, w, h, filter, trafficMode, props } = panel
    const position = panelPosition(view, { ...panel, x: view.edges[side] + panel.x }, side)
    const addressed = filter && chatWithFilter(unused.map(p => p.shape), filter)
    const existing = addressed ? unused.findIndex(p => p.shape === addressed)
      : unused.findIndex(p => mine(p) && p.shape.type as string === type)
    if (existing >= 0) {
      const { shape } = unused.splice(existing, 1)[0]
      updates.push({ id: shape.id, type: shape.type, ...position, meta: { ...shape.meta, ...position.meta }, props: { w, h, ...(filter && { filter }), ...(trafficMode && { trafficMode }), ...props } } as TLShapePartial)
    } else {
      creates.push(withNewChatDefault({ id: createShapeId(), type, ...position, opacity: 1,
        props: { ...fleetPanelDefaultProps(type), userId, deviceId, w, h, ...(filter && { filter }), ...(trafficMode && { trafficMode }), ...props } }) as TLShapePartial)
    }
  }
  editor.markHistoryStoppingPoint()
  rememberHudPlacement(editor, view)
  editor.run(() => {
    forceDeleteShapes(editor, unused.filter(mine).map(p => p.shape.id))
    editor.updateShapes(updates)
    editor.createShapes(creates)
  })
  writePermanentGuides(userId, deviceId, [])
  return [...updates, ...creates].map(shape => shape.id as string)
}

export function recallLayout(editor: Editor, slot: number) {
  const panels = deviceLayouts()[slot]
  const view = hudPlacement(editor)
  if (!view || !panels?.length) return
  arrangePanels(editor, view, panels)
  const first = panels[0]
  if (panels.every(p => p.side === first.side)) {
    const left = first.side === 'left'
    const outside = left ? Math.min(...panels.map(p => p.x)) : Math.max(...panels.map(p => p.x + p.w))
    showBesideColumn(editor, first.side, view.edges[first.side] + outside, readingEdge(editor, view, first.side))
  }
}

// The paper and the column of panels beside it share the screen; panels
// further out are reached by panning. After a layout is chosen, slide the
// paper aside only if that column is cut off. With panels in both margins this
// is the left one. False until the HUD can say where the margins are.
export function showInnerColumn(editor: Editor) {
  const view = hudPlacement(editor)
  if (!view) return false
  const column = hudPanels(editor, view.origins).filter(p => p.side === 'left')
    .reduce<PanelRect | null>((inner, p) => !inner || p.x + p.w > inner.x + inner.w ? p : inner, null)
  if (!column) return true
  const viewport = editor.getViewportScreenBounds()
  const outer = view.edges.left - getLayoutReadabilityTokens(viewport).marginGap - column.w
  if (isPhoneViewport()) {
    // A phone has no room for both, so the column that was asked for has the screen.
    const camera = editor.getCamera(), dx = readingLeft(editor) - outer
    if (dx > 0) setCameraForApp(editor, { ...camera, x: camera.x + dx / camera.z })
    return true
  }
  const edge = readingEdge(editor, view, 'left')
  if (outer < readingLeft(editor) && edge < viewport.maxX) showBesideColumn(editor, 'left', outer, edge)
  return true
}

export function readingLayout(editor: Editor, mode: 'Chat' | 'Editor' | 'Stack' | 'Lean', side: FleetMarginSide) {
  const view = hudPlacement(editor)
  if (!view) return
  if (mode === 'Lean') {
    if (!currentDocumentInfo) return
    setPaperLeanVisible(currentDocumentInfo.name, true)
    const section = getVisiblePaperLeanSections(editor)[0]
    const bounds = section && editor.getShapePageBounds(section.shapeId)
    if (bounds) {
      const outer = editor.pageToScreen({ x: bounds.x + Math.min(bounds.w, PAPER_LEAN_READ_WIDTH), y: 0 }).x
      showBesideColumn(editor, 'right', outer, visiblePaperInk(editor)?.left ?? view.edges.left)
    }
    return
  }
  const vp = editor.getViewportScreenBounds()
  const { gap, marginGap, columnW, totalH } = getLayoutReadabilityTokens(vp)
  const left = side === 'left'
  const edge = readingEdge(editor, view, side)
  const span = left ? edge - view.edges.left : view.edges.right - edge
  const w = Math.max(240, Math.min(columnW, Math.floor(vp.maxX - readingLeft(editor) - span - marginGap)))
  const x = left ? -marginGap - w : marginGap
  const h = mode === 'Stack' ? Math.floor((totalH - gap) / 2) : totalH
  const y = Math.min(100, Math.max(0, vp.h - totalH))
  const panels: SlotPanel[] = [{ type: mode === 'Editor' ? 'fleet-source-editor' : 'fleet-chat', x, y, w, h, side }]
  if (mode === 'Stack') panels.push({ type: 'fleet-source-editor', x, y: y + h + gap, w, h, side })
  arrangePanels(editor, view, panels)
  showBesideColumn(editor, side, view.edges[side] + x + (left ? 0 : w), edge)
}
