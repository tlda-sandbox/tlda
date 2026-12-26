import type { ClipBounds } from '../CanvasClipPanel'
import { crossAxis, type Axis } from '../shapes/document-flow-axis'
import type { FleetMargins } from '../shapes/fleet-layout-wrap'

export type FleetHudDefaultAnchor = {
  panOffset: number
  cameraY: number
}

/** Each camera adds a constant screen-pixel offset to its document edge.
 * Panel coordinates and widths are already in the HUD's unscaled frame. */
export function fleetHudMarginCameras(edges: FleetMargins, offsets: FleetMargins): FleetMargins {
  return { left: edges.left + offsets.left, right: edges.right + offsets.right }
}

export function translateFleetHudMarginOffsets(offsets: FleetMargins, panelMotion: FleetMargins): FleetMargins {
  return { left: offsets.left - panelMotion.left, right: offsets.right - panelMotion.right }
}

/** Positions saved before the margins were stored are bare screen pixels: true
 * only for the view they were saved in. One that would lay the left panels over
 * the document is out of date, so those start again beside it. */
export function fleetHudMarginOffsets({
  leftCamera, leftPanelEnd, rightPanelStart, edges, paperRight, defaultGap, positioned,
}: {
  leftCamera: number
  leftPanelEnd?: number
  rightPanelStart: number
  edges: FleetMargins
  paperRight: number
  defaultGap: number
  positioned: boolean
}): FleetMargins {
  if (positioned && leftPanelEnd !== undefined && leftPanelEnd + leftCamera > edges.left) {
    leftCamera = edges.left - defaultGap - leftPanelEnd
  }
  if (!Number.isFinite(rightPanelStart)) {
    return { left: leftCamera - edges.left, right: leftCamera - edges.right }
  }
  const oldRightPanel = rightPanelStart + leftCamera
  let rightGap = defaultGap
  if (positioned && oldRightPanel >= edges.right) rightGap = oldRightPanel - edges.right
  else if (positioned && oldRightPanel < paperRight) rightGap = oldRightPanel - paperRight
  return { left: leftCamera - edges.left, right: rightGap - rightPanelStart }
}

/** A deck's panels ride above the slides, so their saved height is a distance
 * from the slides' top edge. `savedGap` is null for a position saved before that
 * distance was stored, a bare screen height that may now be on the slides. */
export function fleetHudDeckCameraY({ cameraY, savedGap, deckTop, panelsEnd, defaultGap }: {
  cameraY: number
  savedGap: number | null
  deckTop: number
  panelsEnd: number
  defaultGap: number
}): number {
  if (savedGap !== null) return deckTop + savedGap
  return panelsEnd + cameraY > deckTop ? deckTop - defaultGap - panelsEnd : cameraY
}

/** Compare document and panel edges in the panel's owner coordinate frame. */
export function fleetHudNearMarginFarEdge(
  panels: readonly { bounds: ClipBounds; offset?: { x: number; y: number } }[],
  docNear: number,
  marginAxis: Axis,
): number | undefined {
  let edge: number | undefined
  for (const { bounds, offset } of panels) {
    const far = marginAxis === 'x' ? bounds.x + bounds.w : bounds.y + bounds.h
    if (far > docNear + (offset?.[marginAxis] ?? 0) + 1) continue
    if (edge === undefined || far > edge) edge = far
  }
  return edge
}

export function fleetHudAnchorForPersistence({
  flowAxis,
  baseAnchor,
  effectiveAnchor,
}: {
  flowAxis: Axis
  baseAnchor: FleetHudDefaultAnchor
  effectiveAnchor: FleetHudDefaultAnchor
}): FleetHudDefaultAnchor {
  return flowAxis === 'y'
    ? { panOffset: effectiveAnchor.panOffset, cameraY: baseAnchor.cameraY }
    : { panOffset: baseAnchor.panOffset, cameraY: effectiveAnchor.cameraY }
}

export function translateFleetHudAnchorForDocumentWrap({
  flowAxis,
  baseAnchor,
  dx,
  dy,
  screenDx = 0,
}: {
  flowAxis: Axis
  baseAnchor: FleetHudDefaultAnchor
  dx: number
  dy: number
  screenDx?: number
}): FleetHudDefaultAnchor {
  const anchor = fleetHudAnchorForPersistence({
    flowAxis,
    baseAnchor,
    effectiveAnchor: {
      panOffset: baseAnchor.panOffset - dx,
      cameraY: baseAnchor.cameraY - dy,
    },
  })
  return { ...anchor, panOffset: anchor.panOffset + screenDx }
}

/**
 * Where the HUD's camera sits.
 *
 * The HUD's shapes are fixed relative to the screen in one direction and relative
 * to the slides in the other. That is the rule, not a hack.
 *
 * In one sentence with no document type in it: **screen-fixed along the axis the
 * pages flow, document-fixed across it.**
 *
 * - Along the flow: the layout's near edge sits `screenPad` from the edge of the
 *   screen and stays there while you move through the document. You travel on
 *   this axis, so the HUD has to hold still on it.
 * - Across the flow: the layout's far edge sits `marginGap` before the document's
 *   near edge, projected to screen — it lives in the margin and moves with the
 *   document. The gap is the distance between nearest lines: the document's
 *   margin and the layout's near edge.
 *
 * A paper flows down, so it is screen-fixed vertically and rides in the side
 * margin. A deck flows across, so it is screen-fixed horizontally and rides in
 * the margin above. Both are this function with a different axis; neither is a
 * case, and there is no branch on which kind of document it is. The rule holds
 * unconditionally: when the slides fill the viewport the margin is off screen and
 * the band goes with it. That is deliberate. An unpositioned band tracks back on
 * its own as room returns; a positioned one holds where it was saved.
 *
 * Every term is read off the layout's own bounds, which is what lets it place a
 * layout whose shapes are somewhere unexpected rather than trusting a stored
 * number to still mean what it meant when it was written.
 */
export function computeFleetHudDefaultAnchor({
  bounds,
  nearMarginFarEdge,
  docNearScreen,
  flowAxis,
  screenPad,
  marginGap,
}: {
  bounds: ClipBounds
  /**
   * Far edge of the NEAR-margin group on the margin axis, in `bounds`' own
   * coordinate space. The near margin is the shapes between the document and
   * the edge the HUD is anchored to — everything whose far edge is at or before
   * the document's near edge. Omit it and the whole layout's far edge is used,
   * which is the same number for any layout living in one margin.
   */
  nearMarginFarEdge?: number
  /** The document's near edge on the margin axis, projected to screen. */
  docNearScreen: number
  flowAxis: Axis
  screenPad: number
  marginGap: number
}): FleetHudDefaultAnchor {
  const marginAxis = crossAxis(flowAxis)
  const alongFlow = screenPad - (flowAxis === 'x' ? bounds.x : bounds.y)
  // The edge that sits one marginGap before the document belongs to the NEAR
  // margin. Using the whole layout's far edge is the same thing for every
  // variant that lives in one margin, and wrong for the one that straddles:
  // both-margins puts a source editor past the document, so its bounding box's
  // far edge is on the FAR side — and anchoring that in the near margin drags
  // the entire arrangement, document-shaped gap and all, into the near margin.
  // Measured on a 13" at 1470x866: every panel 1347px left of where it belongs,
  // a two-column layout in the left margin with a hole where the document should
  // go.
  const layoutFarEdge = marginAxis === 'x' ? bounds.x + bounds.w : bounds.y + bounds.h
  const farEdge = nearMarginFarEdge ?? layoutFarEdge
  // One rule, both axes: the layout's FAR edge lands one marginGap BEFORE the
  // document's near edge — beside a paper, above a deck. The HUD's bottom edge
  // is to a slide's top edge as its right edge is to a chapter's left edge. The
  // paper case is the reference and this is it rotated.
  //
  // This used to except decks: a slide fills the viewport, so above the top
  // edge was off screen and the band went invisible. Measured on pic-dev
  // ebacba1d3: deck top at screen 0, panels at bottom -55, 0 of 6 on screen.
  // The exception put the band along the top, overlapping the slides — but it
  // belongs above the deck, not on top of it. So the rule stands and the
  // exception is gone, with nothing in its place: at deck top 0 the band is off
  // screen, exactly as ebacba1d3 measured, and that is deliberate, over any
  // fallback.
  const acrossFlow = docNearScreen - marginGap - farEdge

  // The margin is where the layout WANTS to be. Being on screen is NOT what it has to be: an
  // off-screen band is a legitimate state, not something to recover from. You can swipe up to the
  // HUD when you want to see it, and otherwise it is out of sight. Zooming into a slide sends the
  // band off the top and that is the feature — the HUD gets out of the way while someone is
  // presenting. So no clamping, no pinning, no rescue here, in any direction: if the geometry
  // puts the band off screen, off screen is correct.
  //
  // A document only leaves a usable margin if it doesn't fill the viewport across its flow. A
  // portrait page doesn't, so a paper's layout sits beside it and this changes nothing. A slide
  // fills the screen, so the margin above it is off the top — measured on pic-dev ebacba1d3: deck
  // top at screen 0, panels at bottom -55, 0 of 6 on screen. That measurement was once read as a
  // defect and is now the documented behaviour. No clamp in any direction. I added a downward one
  // to stop the layout going off screen and it did the opposite of what it was for: pushing the
  // band toward the slide is what puts the panels ON it. A later least-move pin (band top to the
  // viewport top) had the symmetric fault: it forced the band permanently visible and removed the
  // property above. Two chats laid almost exactly over a slide is the failure to avoid.
  //
  // The layout went off screen because it was 2.3x the size of the screen, not
  // because the rule was wrong. That cause is fixed — sized against the pinned
  // axis now — so the rule stands on its own: across the flow, the layout's far
  // edge sits one marginGap before the document's near edge, and it stays out of
  // the document instead of being dragged over it.
  return {
    panOffset: flowAxis === 'x' ? alongFlow : acrossFlow,
    cameraY: flowAxis === 'y' ? alongFlow : acrossFlow,
  }
}

/**
 * Carry a held anchor to a camera at another zoom, keeping the panels the same
 * distance from the document's near edge on screen.
 *
 * `anchor` is where the HUD sits when the main camera is `baseCam`, so the
 * document's motion is measured from `baseCam` to `cam`, including any pan
 * since then. The caller then makes `cam` the base.
 */
export function rebaseFleetHudAnchorOnZoom({
  flowAxis,
  anchor,
  baseCam,
  cam,
  docNear,
}: {
  flowAxis: Axis
  anchor: FleetHudDefaultAnchor
  baseCam: { x: number; y: number; z: number }
  cam: { x: number; y: number; z: number }
  docNear: number | null
}): FleetHudDefaultAnchor {
  const marginAxis = crossAxis(flowAxis)
  const deltaAcross =
    docNear !== null && Number.isFinite(docNear)
      ? (docNear + cam[marginAxis]) * cam.z - (docNear + baseCam[marginAxis]) * baseCam.z
      : (cam[marginAxis] - baseCam[marginAxis]) * cam.z
  return flowAxis === 'x'
    ? { panOffset: anchor.panOffset, cameraY: anchor.cameraY + deltaAcross }
    : { panOffset: anchor.panOffset + deltaAcross, cameraY: anchor.cameraY }
}
