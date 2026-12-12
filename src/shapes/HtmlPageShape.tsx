import type { TLShapeId } from 'tldraw'
import { HtmlPageShapeUtilBase } from '../document-pages/HtmlPageView'
import { htmlHeadingPositions, htmlScrollyRegions } from '../document-pages/htmlPageRegistries'
import { clearHtmlHeadingOutline } from '../htmlHeadingOutline'
import { htmlIframeElements, disposeHtmlIframeLoadWaiters } from '../htmlIframeRegistry'
import { clearHtmlTextSelection } from '../htmlSelection'
import { appReaderHost } from './appReaderHost'
import { htmlFigureKeys } from './figureReportInvalidation'

/** The app's HTML page: the shared page view (src/document-pages), with the app as its host. */
export class HtmlPageShapeUtil extends HtmlPageShapeUtilBase {
  readonly host = appReaderHost
}

/** Clean up global maps for a deleted shape. Call from store listener on shape removal. */
export function cleanupHtmlShapeData(shapeId: string) {
  htmlHeadingPositions.delete(shapeId)
  clearHtmlHeadingOutline(shapeId)
  htmlFigureKeys.delete(shapeId)
  htmlIframeElements.delete(shapeId)
  // The shape is gone, so no reload of it can ever complete. Release the
  // waiters rather than leave them pending on a document that will not arrive.
  disposeHtmlIframeLoadWaiters(shapeId)
  htmlScrollyRegions.delete(shapeId)
  clearHtmlTextSelection(shapeId)
}

// Post-hydration figure reconcile, called once per document from the
// synced-remote effect in SvgDocument. Any baseline present now was set by a
// keyed report that arrived before the room snapshot hydrated, so its retire
// saw a partial store; drop those baselines and ask the live iframes for
// fresh authoritative keyed reports, each of which retires as a first report
// in the tlda-figures handler. Pages that never reported need nothing: their
// eventual first report is necessarily post-hydration. This touches only the
// key map and live iframe windows — no store records here; the handler's
// retire stays the single deletion path (svg-figure records parented to the
// reporting page, nothing else).
export function reconcileFigureReportsAfterHydration(shapeIds: TLShapeId[]) {
  for (const id of shapeIds) {
    if (!htmlFigureKeys.delete(id)) continue
    // No entry: the frame is not live (never loaded, torn down, or gone).
    // Skip the request — the frame's own load sequence always schedules
    // fresh keyed reports, which now arrive as first reports and retire;
    // a deleted page already cleared its baseline via cleanupHtmlShapeData.
    const frame = htmlIframeElements.get(id)
    if (!frame) continue
    // Null window: detached since registration. Skip — remount re-registers
    // and re-reports through the same first-report path.
    const win = frame.contentWindow
    if (!win) continue
    win.postMessage({ type: 'tlda-request-figures' }, '*')
  }
}
