import type { Editor } from 'tldraw'
import type { HudPlacement } from './shapes/fleet-placement'
import { setCameraForApp } from './appCameraMoves'

export const PAPER_LEAN_READ_WIDTH = 600

// The fixed vertical toolbar covers the page and HUD alike. Horizontal
// layouts have no such obstruction at the left edge.
export function readingLeft(editor: Editor) {
  const viewport = editor.getViewportScreenBounds()
  const toolbar = editor.getContainer()?.querySelector('.tlui-main-toolbar--vertical')
  return Math.max(viewport.minX, toolbar?.getBoundingClientRect().right ?? viewport.minX) + 2
}

// Measure only at an explicit request to put something beside the paper.
// Non-text pages have no known blank margins, so keep their whole width.
export function visiblePaperInk(editor: Editor, pageId?: string) {
  const container = editor.getContainer?.()
  if (!container) return null
  let left = Infinity, right = -Infinity
  for (const page of container.querySelectorAll<HTMLElement>('.tl-shape[data-shape-type="svg-page"]')) {
    if (pageId && page.dataset.shapeId !== pageId) continue
    const box = page.getBoundingClientRect()
    if (box.bottom <= 0 || box.top >= window.innerHeight || page.closest('.fleet-hud-wrap')) continue
    for (const span of page.querySelectorAll('.svg-page-content svg text')) {
      const rect = span.getBoundingClientRect()
      if (!rect.width || !rect.height) continue
      left = Math.min(left, rect.left)
      right = Math.max(right, rect.right)
    }
  }
  return left < right ? { left, right } : null
}

// Protect the column being read. On the right this is Lean while it is
// visible, even when the paper itself is still in view.
export function readingEdge(editor: Editor, view: HudPlacement, side: 'left' | 'right') {
  if (side === 'right' && view.leanLeft !== null) return view.leanLeft
  const ink = visiblePaperInk(editor)
  return side === 'left' ? ink?.right ?? view.paperRight : ink?.left ?? view.edges.left
}

export function showBesideColumn(editor: Editor, side: 'left' | 'right', outer: number, edge: number) {
  const right = editor.getViewportScreenBounds().maxX
  const left = readingLeft(editor)
  // Move only as far as needed to show the pair. If it cannot fit, keep
  // the reading edge clear of the toolbar and the window edge.
  const dx = side === 'left'
    ? Math.min(right - edge, Math.max(0, left - outer))
    : Math.max(left - edge, Math.min(0, right - outer))
  if (dx) {
    const camera = editor.getCamera()
    setCameraForApp(editor, { ...camera, x: camera.x + dx / camera.z })
  }
}
