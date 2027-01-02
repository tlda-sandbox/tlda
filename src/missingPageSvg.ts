import { getPageUrl } from './stores/pageUrlStore'
import { getSvgText, setSvgText } from './stores/svgTextStore'

/**
 * Load a page the canvas has not drawn yet, for a panel that shows it. Answers
 * whether the page is there. An answer the panel no longer waits for is dropped,
 * one from an address the page has since left is asked for again, and a page that
 * came by itself meanwhile stays.
 */
export async function loadMissingPage(shapeId: string, pageIndex: number, isWanted: () => boolean): Promise<boolean> {
  while (!getSvgText(shapeId)) {
    const url = getPageUrl(pageIndex)
    if (!url) return false
    const response = await fetch(url)
    const text = response.ok ? await response.text() : null
    if (!isWanted()) return false
    if (getPageUrl(pageIndex) !== url) continue
    if (!text) return !!getSvgText(shapeId)
    if (!getSvgText(shapeId)) setSvgText(shapeId, text)
  }
  return true
}
