import { cropSvgMarkup } from '../../packages/tlda-notebook/src/core/crop.mjs'
import { paperItemName } from '../../shared/paper-item-link.mjs'
import { appendToken } from '../authToken'
import { fetchDocConfig } from '../pageSource'
import { fetchSourceMap, type Label } from '../sourceMap'

async function paperItemImage(url: string, label: Label, name: string, signal: AbortSignal) {
  const { yTop, yBottom } = label
  if (yTop == null || yBottom == null || !Number.isFinite(yTop) || !Number.isFinite(yBottom) || yBottom <= yTop) return null
  const response = await fetch(appendToken(url), { signal })
  if (!response.ok) return null
  const svg = new DOMParser().parseFromString(await response.text(), 'image/svg+xml').documentElement
  if (svg.localName !== 'svg') return null
  const [, pageTop, , pageHeight] = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number)
  if (!Number.isFinite(pageTop) || !(pageHeight > 0)) return null
  // The source map uses SyncTeX points. The built SVG's viewBox is already
  // in that space, including its negative page origin.
  const top = Math.max(yTop, pageTop)
  const bottom = Math.min(yBottom, pageTop + pageHeight)
  if (bottom <= top) return null
  const cropped = cropSvgMarkup(svg.outerHTML, {
    rect: { x: 0, y: (top - pageTop) / pageHeight, w: 1, h: (bottom - top) / pageHeight },
  })
  const image = new Image()
  image.alt = name
  image.src = `data:image/svg+xml,${encodeURIComponent(cropped)}`
  await image.decode()
  return image
}

export async function loadPaperItemPreview(
  { project, item, target }: { project: string; item: string; target: string | null },
  linkText: string,
  signal: AbortSignal,
): Promise<{ name: string; image: HTMLImageElement | null }> {
  let name = linkText || item
  try {
    const config = await fetchDocConfig(project)
    if (!config) return { name, image: null }
    for (const { texBase, pages } of config.targets || []) {
      if (pages < 1 || (target && target !== texBase)) continue
      signal.throwIfAborted()
      const base = `${config.basePath}${encodeURIComponent(texBase)}`
      const map = await fetchSourceMap(`${base}-source-map.json`, signal).catch(() => null)
      const label = map?.labels?.find(label => label.label === item)
      if (!label) continue
      name = paperItemName(label)
      const image = await paperItemImage(`${base}-page-${label.page}.svg`, label, name, signal)
      return { name, image }
    }
  } catch { /* Use the item's name when its printed passage cannot be shown. */ }
  return { name, image: null }
}
