/**
 * Mark location tagging & temporal clustering for MARGIN annotation groups.
 *
 * Boundary:
 * - Margin marks (`draw`, `arrow`, `geo`, `text`, `line` starting outside the
 *   text column — either in the canvas margin beside the page or the white
 *   page margin) are vertically associated with the document. Strokes created
 *   in rapid succession (within CLUSTER_GAP ms) in the margin on the same page
 *   share one `clusterId` (`clusterScope: 'margin'`) and move vertically as a
 *   unit on rebuild.
 * - On-text drawn marks (starting directly over the text column) are NOT margin
 *   clusters: they receive read-only `sourceAnchor` metadata for MCP
 *   `annotations` only, with NO `clusterId`, and are NEVER blindly shifted
 *   vertically on rebuild. A line under or through words, wherever it starts,
 *   is tied to those words (`penLineWords.ts`) and goes with them alone.
 * - Highlights (`highlight`) NEVER enter temporal clustering and NEVER receive
 *   a pointer-down `sourceAnchor` here — they tag their actual matched source
 *   text span (`sourceLines` + `hlStart`/`hlEnd`) via `highlighterSnap` /
 *   `htmlSelection` and re-anchor via `remapHighlights`.
 * - Marks on an embedded copy (`onEmbedded`) and on a deck (`deckSlide`) also
 *   record which copy or slide for MCP and deck overlays. On a card pinned to
 *   one build that is all: its words never move. A copy that follows the latest
 *   build, as a project's notes on its canvas do, is anchored like any page.
 */

import { embeddedCopyAt } from './renderedPageRef'
import type { Editor, JsonObject, TLShape } from 'tldraw'
import { currentDocumentInfo } from './svgDocumentLoader'
import { annotationSourceAnchorAtCanvasPoint, htmlPageAtCanvasPoint, isCanvasPointInMargin, linePlace, resolveAnnotationSourceAnchor, type AnnotationSourceAnchor } from './annotationSourceAnchor'
import { deckSlideInView } from './loaders/bookDeckInView'
import { markSlideMeta } from './slideMarks'

const CLUSTER_GAP = 5000 // ms — margin shapes within this window share a vertical cluster

/** Shape types that receive card / deck-slide location metadata. */
const MARK_TYPES = new Set(['draw', 'highlight', 'arrow', 'geo', 'text', 'line'])

/** Non-highlight drawn mark types eligible for margin clustering.
 *  Math notes anchor individually at creation via `noteSourceAnchorMeta`;
 *  highlights anchor to their actual source text span via `highlighterSnap` /
 *  `htmlSelection` + `remapHighlights`. */
export const CLUSTERABLE_MARGIN_TYPES = new Set(['draw', 'arrow', 'geo', 'text', 'line'])

/** System shape ID prefixes to skip (deterministic IDs from overlays & WM). */
const SYSTEM_PREFIXES = ['diff-', 'proof-', 'hist-', 'fleet-hud-anchor', 'wm-']

interface ActiveCluster {
  anchor: AnnotationSourceAnchor
  anchorCanvasX: number
  anchorCanvasY: number
  clusterId: string
  lastShapeTime: number
  page: number | string // a paper's page, from 1, or the id of a rendered one
}

let activeCluster: ActiveCluster | null = null
let clusterCounter = 0

/** Reset active margin cluster state (for unit tests). */
export function resetAnchorClusterState() {
  activeCluster = null
  clusterCounter = 0
}

function isSystemShape(shape: TLShape): boolean {
  const id = shape.id.startsWith('shape:') ? shape.id.slice(6) : shape.id
  if (SYSTEM_PREFIXES.some(p => id.startsWith(p))) return true
  const meta = shape.meta as { wmLayerModel?: unknown; panOffset?: unknown; rule?: unknown } | undefined
  if (meta?.wmLayerModel != null) return true
  return false
}

function annotationAnchorLabel(anchor: AnnotationSourceAnchor): string {
  if (anchor.anchored === false) return anchor.reason
  return `${anchor.file}:${anchor.line}`
}

/** Determine which page (1-indexed) a shape falls on by its y coordinate. */
function getShapePage(
  shapeY: number,
  pages: Array<{ bounds: { x: number; y: number; width: number; height: number } }>,
): number | null {
  for (let i = 0; i < pages.length; i++) {
    const b = pages[i].bounds
    if (shapeY >= b.y && shapeY < b.y + b.height) {
      return i + 1
    }
  }
  return null
}

/**
 * Tag a newly created mark shape with card/slide/source metadata, and group
 * MARGIN marks into temporal vertical clusters.
 * Called from the afterCreate handler — async, fire-and-forget.
 */
export async function anchorShape(
  editor: Editor,
  shape: TLShape,
): Promise<void> {
  if (!MARK_TYPES.has(shape.type)) return
  if (isSystemShape(shape)) return
  if ((shape.meta as { anchorLocked?: boolean } | undefined)?.anchorLocked) return

  const doc = currentDocumentInfo
  if (!doc) return

  // A mark on an embedded copy of another document (a card) is about that
  // document, not this one: record which copy, file and line so agents read
  // it as a mark on the embedded document. A pinned copy gets no source anchor,
  // so the mark stays where it was made.
  const embedded = embeddedCopyAt(editor, shape.x, shape.y)
  if (embedded) {
    const current = editor.getShape(shape.id)
    if (!current) return
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      meta: { ...current.meta, onEmbedded: embedded as unknown as JsonObject },
    })
    if (!('line' in embedded)) {
      let tries = 0
      const fill = () => {
        const latest = editor.getShape(shape.id)
        if (!latest) return
        const again = embeddedCopyAt(editor, shape.x, shape.y)
        if (again && 'line' in again) {
          editor.updateShape({
            id: shape.id,
            type: shape.type,
            meta: { ...latest.meta, onEmbedded: again as unknown as JsonObject },
          })
        } else if (++tries < 20) {
          window.setTimeout(fill, 500)
        }
      }
      window.setTimeout(fill, 500)
    }
    if (embedded.version) return
  }

  const onSlide = markSlideMeta(editor, shape.x, shape.y)
  if (onSlide.anchorSlide) editor.updateShape({ id: shape.id, type: shape.type, meta: onSlide as unknown as JsonObject })

  // A deck is one page, so the page says nothing; record the slide the mark
  // is on (or just beside, marked near) for agents reading annotations and
  // deck capture overlays.
  let deckSlide: JsonObject | null = null
  const deckPage = doc.deckLayout && doc.pages.length === 1 ? doc.pages[0] : null
  const markBounds = deckPage ? editor.getShapePageBounds(shape.id) : null
  if (deckPage && doc.deckLayout && markBounds) {
    const b = deckPage.bounds
    const slide = deckSlideInView(
      { x: b.x, y: b.y, w: b.width, h: b.height },
      doc.deckLayout,
      doc.slideInfo?.[0]?.slides ?? [],
      { minX: markBounds.minX, minY: markBounds.minY, maxX: markBounds.maxX, maxY: markBounds.maxY },
    )
    if (slide) {
      deckSlide = {
        n: slide.index + 1,
        h: slide.indexh,
        v: slide.indexv,
        ...(slide.title ? { title: slide.title } : {}),
        ...(slide.id ? { id: slide.id } : {}),
        ...(slide.near ? { near: true } : {}),
      }
      const current = editor.getShape(shape.id)
      if (current) {
        editor.updateShape({
          id: shape.id,
          type: shape.type,
          meta: { ...current.meta, deckSlide },
        })
      }
    }
  }

  // Highlights tag their actual source text span on stroke completion
  // (`snapHighlighterToText` / `snapHtmlHighlightToText`), never a pointer-down
  // cluster anchor.
  if (!CLUSTERABLE_MARGIN_TYPES.has(shape.type)) return

  const onPage = htmlPageAtCanvasPoint(editor, shape.x, shape.y)?.shape.id ?? getShapePage(shape.y, doc.pages)
  if (!onPage) return
  // Marks on two slides are never one group: only one of the slides may move.
  const shapePage = onSlide.anchorSlide ? `${onPage}#${onSlide.anchorSlide.n}` : onPage

  const inMargin = isCanvasPointInMargin(editor, doc, shape.x, shape.y)

  if (!inMargin) {
    // On-text mark (underline, cross-out, circle over prose): record read-only
    // source location for MCP `annotations`, with NO clusterId — never blindly
    // shifted vertically on rebuild when text reflows horizontally.
    const anchor = await annotationSourceAnchorAtCanvasPoint(editor, doc, shape.x, shape.y)
    if (!anchor) return
    const current = editor.getShape(shape.id)
    if (!current) return
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      meta: {
        ...current.meta,
        ...(deckSlide ? { deckSlide } : {}),
        sourceAnchor: anchor as unknown as JsonObject,
      },
    })
    return
  }

  // Margin mark: join active margin cluster if within CLUSTER_GAP on same page.
  const now = Date.now()
  if (
    activeCluster &&
    now - activeCluster.lastShapeTime < CLUSTER_GAP &&
    activeCluster.page === shapePage
  ) {
    activeCluster.lastShapeTime = now
    const current = editor.getShape(shape.id)
    if (!current) return
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      meta: {
        ...current.meta,
        ...(deckSlide ? { deckSlide } : {}),
        sourceAnchor: activeCluster.anchor as unknown as JsonObject,
        clusterId: activeCluster.clusterId,
        clusterScope: 'margin',
        anchorCanvasX: activeCluster.anchorCanvasX,
        ...linePlace(editor, activeCluster.anchorCanvasY),
      },
    })
    return
  }

  // New margin cluster — look up source anchor for this margin position.
  const anchor = await annotationSourceAnchorAtCanvasPoint(editor, doc, shape.x, shape.y)
  if (!anchor) return

  // Record anchorCanvasY at the anchor's resolved vertical baseline (falling
  // back to shape.y) so `deltaY = newResolvedY - anchorCanvasY` on rebuild is
  // zero on a no-op reload and exact on vertical shift.
  const resolvedInit = anchor.anchored !== false
    ? await resolveAnnotationSourceAnchor(editor, doc, anchor).catch(() => null)
    : null
  const anchorCanvasY = resolvedInit?.anchored ? resolvedInit.canvasY : shape.y

  const clusterId = `cluster-${++clusterCounter}-${now}`

  activeCluster = {
    anchor,
    anchorCanvasX: shape.x,
    anchorCanvasY,
    clusterId,
    lastShapeTime: now,
    page: shapePage,
  }

  // Re-read current shape after the async gap so concurrent meta writes
  // (createdAt, authorId, deckSlide) are never clobbered.
  const current = editor.getShape(shape.id)
  if (!current) return

  editor.updateShape({
    id: shape.id,
    type: shape.type,
    meta: {
      ...current.meta,
      ...(deckSlide ? { deckSlide } : {}),
      sourceAnchor: anchor as unknown as JsonObject,
      clusterId,
      clusterScope: 'margin',
      anchorCanvasX: shape.x,
      ...linePlace(editor, anchorCanvasY),
    },
  })

  console.log(`[Anchor] New margin cluster ${clusterId} at ${annotationAnchorLabel(anchor)}`)
}
