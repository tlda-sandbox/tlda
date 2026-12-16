import { createShapeId, type Editor, type TLShapePartial } from 'tldraw'
import { getDeviceId, getHumanId } from '../fleet/fleet-data.mjs'
import { getPref, setPref } from '../preferences'
import { getLayoutReadabilityTokens } from '../readabilityProfile'
import { PAPER_LEAN_READ_WIDTH, readingLeft, showBesidePaper, visiblePaperInk } from '../paperReadingWidth'
import { getVisiblePaperLeanSections, setPaperLeanVisible } from '../paperLeanVisibility'
import { currentDocumentInfo } from '../loaders/types'
import { fleetPanelDefaultProps, type FleetPanelType } from './fleet-panel-registry'
import { hudPanels, hudPlacement, panelPosition, rememberHudPlacement, type HudPlacement, type PanelRect } from './fleet-placement'
import { writePermanentGuides } from './fleet-permanent-guide-store'
import type { FleetMarginSide } from './fleet-layout-wrap'
import { forceDeleteShapes } from './fleet-utils'

type SlotPanel = PanelRect & { type: FleetPanelType; side: FleetMarginSide }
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
function arrange(editor: Editor, view: HudPlacement, panels: SlotPanel[]) {
  const userId = getHumanId(), deviceId = getDeviceId()
  if (!userId || !deviceId || !panels.length) return
  const unused = hudPanels(editor, view.origins)
  const updates: TLShapePartial[] = [], creates: TLShapePartial[] = []
  for (const panel of panels) {
    const { type, side, w, h } = panel
    const position = panelPosition(view, { ...panel, x: view.edges[side] + panel.x }, side)
    const existing = unused.findIndex(p => p.shape.type as string === type)
    if (existing >= 0) {
      const { shape } = unused.splice(existing, 1)[0]
      updates.push({ id: shape.id, type: shape.type, ...position, meta: { ...shape.meta, ...position.meta }, props: { w, h } } as TLShapePartial)
    } else {
      creates.push({ id: createShapeId(), type, ...position, opacity: 1,
        props: { ...fleetPanelDefaultProps(type), userId, deviceId, w, h } } as TLShapePartial)
    }
  }
  editor.markHistoryStoppingPoint()
  rememberHudPlacement(editor, view)
  editor.run(() => {
    forceDeleteShapes(editor, unused.map(p => p.shape.id))
    editor.updateShapes(updates)
    editor.createShapes(creates)
  })
  writePermanentGuides(userId, deviceId, [])
}

export function recallLayout(editor: Editor, slot: number) {
  const panels = deviceLayouts()[slot]
  const view = hudPlacement(editor)
  if (!view || !panels?.length) return
  arrange(editor, view, panels)
  const first = panels[0]
  if (panels.every(p => p.side === first.side)) {
    const left = first.side === 'left'
    const outside = left ? Math.min(...panels.map(p => p.x)) : Math.max(...panels.map(p => p.x + p.w))
    showBesidePaper(editor, first.side, view.edges[first.side] + outside, left ? view.edges.right : view.edges.left)
  }
}

export function readingLayout(editor: Editor, mode: 'Chat' | 'Editor' | 'Stack' | 'Lean', side: FleetMarginSide) {
  // The right margin normally follows the far edge of Lean. A request for
  // another column immediately beside the paper vacates that space locally.
  if (side === 'right' && currentDocumentInfo && getVisiblePaperLeanSections(editor).length && mode !== 'Lean') {
    setPaperLeanVisible(currentDocumentInfo.name, false)
  }
  const view = hudPlacement(editor)
  if (!view) return
  if (mode === 'Lean') {
    if (!currentDocumentInfo) return
    setPaperLeanVisible(currentDocumentInfo.name, true)
    const section = getVisiblePaperLeanSections(editor)[0]
    const bounds = section && editor.getShapePageBounds(section.shapeId)
    if (bounds) showBesidePaper(editor, 'right', editor.pageToScreen({ x: bounds.x + Math.min(bounds.w, PAPER_LEAN_READ_WIDTH), y: 0 }).x, view.edges.left)
    return
  }
  const vp = editor.getViewportScreenBounds()
  const { gap, marginGap, columnW, totalH } = getLayoutReadabilityTokens(vp)
  const left = side === 'left'
  const ink = visiblePaperInk(editor)
  const span = left ? (ink?.right ?? view.edges.right) - view.edges.left : view.edges.right - (ink?.left ?? view.edges.left)
  const w = Math.max(240, Math.min(columnW, Math.floor(vp.maxX - readingLeft(editor) - span - marginGap)))
  const x = left ? -marginGap - w : marginGap
  const h = mode === 'Stack' ? Math.floor((totalH - gap) / 2) : totalH
  const y = Math.min(100, Math.max(0, vp.h - totalH))
  const panels: SlotPanel[] = [{ type: mode === 'Editor' ? 'fleet-source-editor' : 'fleet-chat', x, y, w, h, side }]
  if (mode === 'Stack') panels.push({ type: 'fleet-source-editor', x, y: y + h + gap, w, h, side })
  arrange(editor, view, panels)
  showBesidePaper(editor, side, view.edges[side] + x + (left ? 0 : w), left ? view.edges.right : view.edges.left)
}
