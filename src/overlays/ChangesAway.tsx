/**
 * Show diff says where the changes are that aren't on the screen, and goes to
 * them: "3 changes below". It counts the document being read. Past its last
 * change, it counts the next document that has any, and names it.
 */
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import { AwayMarker } from '../columns/AwayMarker'
import { PAGE_HEIGHT, TARGET_WIDTH } from '../layoutConstants'
import { printedTargets, type DiffChange } from '../printedDiff'

export function ChangesAway({ editor, pages, changes, columnX, onGo }: {
  editor: Editor
  pages: readonly { shapeId: TLShapeId }[]
  changes: readonly DiffChange[]
  columnX: number
  onGo: (y: number) => void
}) {
  const away = useValue('changes-away', () => {
    if (!changes.length) return null
    const view = editor.getViewportPageBounds(), zoom = editor.getZoomLevel(), screen = editor.getViewportScreenBounds()
    const left = Math.max(view.x, columnX), right = Math.min(view.maxX, columnX + TARGET_WIDTH)
    const middle = (right - left) * zoom < 120 ? view.center.x : (left + right) / 2
    const placed = changes.flatMap(({ texBase, page, y }) => {
      const shape = editor.getShape(pages[page - 1]?.shapeId)
      return shape ? [{ texBase, y: shape.y + y * PAGE_HEIGHT }] : []
    })
    const reading = printedTargets(pages.length).reverse().find(({ first }) => (editor.getShape(pages[first - 1].shapeId)?.y ?? Infinity) <= view.center.y)
    const beyond = (sign: 1 | -1, edge: number) => {
      const those = placed.filter(({ y }) => (y - edge) * sign > 0).sort((a, b) => (a.y - b.y) * sign)
      if (!those.length) return null
      const same = those.filter(({ texBase }) => texBase === those[0].texBase)
      return { y: same[0].y, count: same.length, elsewhere: same[0].texBase === reading?.texBase ? '' : same[0].texBase }
    }
    return { x: Math.round(screen.x + (middle - view.x) * zoom), above: beyond(-1, view.y + 48 / zoom), below: beyond(1, view.maxY - 100 / zoom) }
  }, [editor, pages, changes, columnX])
  if (!away) return null
  return (['above', 'below'] as const).map(way => {
    const next = away[way]
    return next && (
      <AwayMarker key={way} way={way} x={away.x} onClick={() => onGo(next.y)}>
        {next.count} change{next.count === 1 ? '' : 's'} {way}{next.elsewhere && `, in ${next.elsewhere}`}
      </AwayMarker>
    )
  })
}
