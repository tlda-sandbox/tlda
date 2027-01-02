import { useEffect, useSyncExternalStore } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import { getDrawnHistoryVersion, getHistoryPaper, subscribeHistoryClock } from './historyClock'
import type { Beside } from './historyTour'
import { holdHighlights } from './stores/changeStore'
import { getSvgViewBox } from './stores/svgViewBoxStore'
import { getMainEditor } from './wm/editor-host-bridge'

const paperVersion = () => getHistoryPaper()?.version

function Marks({ editor, beside: { panel, version, stop } }: { editor: Editor; beside: Beside }) {
  // Both go when the viewer closes the doc view, shows something else in it, or
  // takes the clock to where the paper was another version.
  const there = useValue('earlier version beside', () => {
    const props = editor.getShape(panel as TLShapeId)?.props as { version?: string } | undefined
    return props?.version === stop.before?.version
  }, [editor, panel, stop])
  const now = useSyncExternalStore(subscribeHistoryClock, paperVersion)
  const drawn = useSyncExternalStore(subscribeHistoryClock, getDrawnHistoryVersion)
  const beside = there && now === version && drawn === (version ?? '')
  const page = useValue('the paper page beside it', () => {
    const shape = editor.getCurrentPageShapes().filter(shape => (shape.type as string) === 'svg-page')
      .sort((a, b) => editor.getShapePageBounds(a.id)!.y - editor.getShapePageBounds(b.id)!.y)[stop.page - 1]
    const bounds = shape && editor.getShapePageBounds(shape.id)
    if (!bounds) return null
    const { x, y } = editor.pageToScreen(bounds)
    return { id: shape.id as string, left: x, top: y, width: bounds.w * editor.getZoomLevel() }
  }, [editor, stop])
  const id = page?.id

  useEffect(() => {
    if (!beside || !id || !stop.lit) return
    const box = getSvgViewBox(id)
    return box && holdHighlights(id, stop.lit.map(([from, to]) => ({ y: box.minY + from * box.height, height: (to - from) * box.height })))
  }, [beside, id, stop])

  const title = stop.before?.paperTitle
  if (!beside || !page || !title) return null
  return (
    <div className="history-paper-title" style={{ left: page.left, top: page.top, width: page.width }}>
      <div className="paper-version-title" style={{ fontSize: page.width / 34 }}>{title}</div>
    </div>
  )
}

/** What belongs on the paper while an earlier version stands beside it: which version this is, and the lines that changed. */
export function HistoryBeside({ tour }: { tour: typeof import('./historyTour') }) {
  const { beside } = useSyncExternalStore(tour.subscribeTour, tour.getTourState)
  const editor = beside && getMainEditor()
  return editor ? <Marks key={beside.panel} editor={editor} beside={beside} /> : null
}
