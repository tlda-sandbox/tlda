import { iframeServesShapeId } from '../html-page-navigation-helpers'

// What each HTML page's bridge has reported about it, keyed by shape id, for
// the surfaces that read a page from outside its own view: the table of
// contents, the project tab, the scrolly overlay, link navigation.

// Heading Y positions reported by bridge scripts, keyed by shape ID
export const htmlHeadingPositions = new Map<string, Record<string, number>>()

/** Get the Y offset of a heading anchor within an HTML page shape, or undefined if not found. */
export function getHtmlHeadingY(shapeId: string, anchor: string): number | undefined {
  return htmlHeadingPositions.get(shapeId)?.[anchor]
}

// Scrollytelling region metadata reported by bridge scripts, keyed by shape ID
export interface ScrollyStep {
  y: number           // document offset (px from top of iframe content)
  label: string       // step label from data-labels
  imageUrl: string    // absolute URL to the step's SVG image
  text: string        // step narrative text content
}

export interface ScrollyRegion {
  id: string          // container ID or generated
  startY: number      // top of the image-toggle container
  endY: number        // bottom of the last step element
  steps: ScrollyStep[]
}

export const htmlScrollyRegions = new Map<string, ScrollyRegion[]>()

// What the served page said about its own health, keyed by shape. Reported even
// when healthy, so "checked and fine" is distinguishable from "never checked".
export type DocHealthProbe = {
  state: 'ok' | 'broken' | 'absent' | 'pending' | 'unknown'
  why?: string
  [key: string]: unknown
}
export type DocHealthReport = {
  math: DocHealthProbe
  webr: DocHealthProbe
  reveal: DocHealthProbe
  images?: DocHealthProbe
  broken: string[]
  // A probe that threw. Kept apart from `broken`: "it is wrong" and "I could
  // not tell" are different answers, and neither one is healthy.
  unknown?: string[]
}
export const htmlDocHealth = new Map<string, DocHealthReport>()

// Anchors awaiting tab-pane activation in late-mounting iframes, keyed by
// shape ID. A peek's click-path broadcast only reaches live instances; a
// docview iframe mounting after the click converges when its own load
// signals (headings, resize) arrive and re-fire the activation post.
export const pendingPaneActivations = new Map<string, { anchor: string; until: number }>()

/** How long after a peek a load signal still re-fires pane activation. */
export const PANE_ACTIVATION_RETRY_MS = 10000

export function postPaneActivationToShapeIframes(shapeId: string, anchor: string) {
  if (typeof document === 'undefined' || !anchor) return
  document.querySelectorAll('iframe').forEach((iframe) => {
    if (!iframeServesShapeId(iframe.getAttribute('src'), shapeId)) return
    try {
      iframe.contentWindow?.postMessage({ type: 'tlda-activate-pane', anchor }, '*')
    } catch {
      // A detached or cross-origin frame: the live instances still converge.
    }
  })
}

export function retryPendingPaneActivation(shapeId: string) {
  const pending = pendingPaneActivations.get(shapeId)
  if (!pending) return
  if (Date.now() > pending.until) {
    pendingPaneActivations.delete(shapeId)
    return
  }
  postPaneActivationToShapeIframes(shapeId, pending.anchor)
}
