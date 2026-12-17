import { useEffect, useState, useSyncExternalStore } from 'react'
import { useEditor, type Editor, type TLShapeId } from 'tldraw'
import { getPaperLeanRailSide } from './besidePaperRestack'
import { htmlIframeElements, onHtmlIframeLoaded } from './htmlIframeRegistry'
import { changed, keyOf, paperPoints, subscribe, version } from './leanCircuitPoints'

// The faint circuit between the paper and its Paper ⇄ Lean column. Each
// column item is joined by a faint line to where its label is printed on the
// paper (the margin point LeanReadingLinks measures). Hovering an item draws
// its own line and the lines from each row of its mapping table to where that
// row's paper item is printed, stronger. Drawn on the canvas, so it moves and
// scales with the pages; it takes no pointer events.

// The column item or mapping row under the pointer, in which column frame.
let hovered: { shapeId: string; element: HTMLElement } | null = null
const wired = new WeakSet<Document>()
function wire(shapeId: string, frame: HTMLIFrameElement) {
  const doc = frame.contentDocument
  if (!doc || wired.has(doc) || !/-paper-lean\//.test(doc.location.pathname)) return
  wired.add(doc)
  doc.addEventListener('mouseover', event => {
    const element = (event.target as HTMLElement | null)?.closest<HTMLElement>('.lean-map tr, .lean-item') ?? null
    const next = element ? { shapeId, element } : null
    if (next?.element === hovered?.element) return
    hovered = next
    changed()
  })
  doc.addEventListener('mouseleave', () => { if (hovered?.shapeId === shapeId) { hovered = null; changed() } })
  changed()
}

type Wire = { x1: number; y1: number; x2: number; y2: number; strong: boolean; railSide: 'left' | 'right' }

/** The rail-facing edge of a column section, level with the element inside it. */
function pageAnchor(editor: Editor, shapeId: string, element: Element, railSide: Wire['railSide']): { x: number; y: number } | null {
  const frame = htmlIframeElements.get(shapeId)
  const bounds = editor.getShapePageBounds(shapeId as TLShapeId)
  if (!frame || !bounds || !frame.offsetWidth) return null
  const scale = bounds.width / frame.offsetWidth
  const rect = element.getBoundingClientRect()
  if (!rect.height) return null
  return { x: railSide === 'left' ? bounds.minX : bounds.maxX, y: bounds.y + (rect.top + Math.min(rect.height, 24) / 2) * scale }
}

function paperAnchor(editor: Editor, target: string, label: string): { x: number; y: number } | null {
  const point = paperPoints.get(keyOf(target, label))
  const bounds = point && editor.getShapePageBounds(point.shapeId)
  return point && bounds ? { x: bounds.x + point.x, y: bounds.y + point.y } : null
}

function wires(editor: Editor): Wire[] {
  const out: Wire[] = []
  const railSide = getPaperLeanRailSide(editor)
  for (const [shapeId, frame] of htmlIframeElements) {
    const doc = frame.contentDocument
    if (!doc || !/-paper-lean\//.test(doc.location.pathname)) continue
    for (const item of doc.querySelectorAll<HTMLElement>('.lean-item')) {
      const anchor = item.querySelector('[data-lean-label]')
      const heading = item.querySelector('h3')
      if (!anchor || !heading) continue
      const strong = hovered?.shapeId === shapeId && (hovered.element === item || item.contains(hovered.element))
      const from = paperAnchor(editor, anchor.getAttribute('data-lean-target') || '', anchor.getAttribute('data-lean-label') || '')
      const to = pageAnchor(editor, shapeId, heading, railSide)
      if (from && to) out.push({ x1: from.x, y1: from.y, x2: to.x, y2: to.y, strong, railSide })
      if (!strong) continue
      // The hovered item's mapping: each row to where its paper item is printed.
      const rows = hovered!.element.matches('tr') ? [hovered!.element] : [...item.querySelectorAll<HTMLElement>('.lean-map tr')]
      for (const row of rows) {
        for (const chip of row.querySelectorAll('td:first-child [data-lean-jump-label]')) {
          const paper = paperAnchor(editor, chip.getAttribute('data-lean-jump-target') || '', chip.getAttribute('data-lean-jump-label') || '')
          const end = pageAnchor(editor, shapeId, row, railSide)
          if (paper && end) out.push({ x1: paper.x, y1: paper.y, x2: end.x, y2: end.y, strong: true, railSide })
        }
      }
    }
  }
  return out
}

export function LeanCircuit() {
  const editor = useEditor()
  const stamp = useSyncExternalStore(subscribe, version)
  // Column frames lay themselves out after they load; wire each one's hover.
  useEffect(() => {
    for (const [shapeId, frame] of htmlIframeElements) wire(shapeId, frame)
    const stopLoads = onHtmlIframeLoaded((shapeId, frame) => wire(shapeId, frame))
    // Pages and columns move and restack on the canvas: draw again when they do.
    const stopShapes = editor.store.listen(changed, { scope: 'document', source: 'all' })
    return () => { stopLoads(); stopShapes() }
  }, [editor])
  const [drawn, setDrawn] = useState<Wire[]>([])
  useEffect(() => {
    const frame = requestAnimationFrame(() => setDrawn(wires(editor)))
    return () => cancelAnimationFrame(frame)
  }, [editor, stamp])
  if (!drawn.length) return null
  return <svg data-paper-lean-circuit style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, overflow: 'visible', pointerEvents: 'none' }}>
    {drawn.map((wire, index) => {
      const bend = Math.max(40, Math.abs(wire.x2 - wire.x1) / 2) * (wire.railSide === 'left' ? 1 : -1)
      return <path key={index} d={`M ${wire.x1} ${wire.y1} C ${wire.x1 + bend} ${wire.y1}, ${wire.x2 - bend} ${wire.y2}, ${wire.x2} ${wire.y2}`}
        fill="none" stroke={wire.strong ? 'rgba(37,99,235,0.55)' : 'rgba(100,116,139,0.14)'} strokeWidth={wire.strong ? 1.6 : 1} />
    })}
  </svg>
}
