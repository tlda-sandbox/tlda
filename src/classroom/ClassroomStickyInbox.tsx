import { useState } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import { StickyInbox } from '../sticky/StickyInbox'
import type { StickyThread } from '../sticky/stickySession'
import type { ClassroomIdentity } from './api'

// Each delivered copy has its own id. A second reply on the same exercise is
// unread even if the reader opened the first one. No read state goes on a shape.
export function ClassroomStickyInbox({ book, mine, roomId, reader, targetMine }: {
  book: Editor
  mine: Editor
  roomId: string
  reader: ClassroomIdentity
  targetMine: () => void
}) {
  const student = reader.role === 'student'
  const owner = student ? reader.studentId : reader.instructorId
  const prefix = 'tlda.sticky.opened.' + JSON.stringify([roomId, owner]) + '.'
  const [opened, setOpened] = useState<Set<string>>(() => new Set())
  const received = useValue('received stickies', () => {
    if (mine.isDisposed) return []
    return mine.getCurrentPageShapesSorted().flatMap(shape => {
      if (String(shape.type) !== 'av-sticky') return []
      const { thread, anchor } = shape.meta as { thread?: StickyThread, anchor?: { exerciseId?: string } }
      if (!thread || thread.bookRoomId !== roomId || (student ? thread.studentId : thread.instructorId) !== owner) return []
      const exercise = anchor?.exerciseId || thread.problemId
      if (typeof exercise !== 'string') return []
      return [{
        id: shape.id,
        counterpart: student ? thread.instructorName || thread.instructorId : thread.studentName || thread.studentId,
        anchor: exercise.replace(/^ans-/, '').replace(/^exr-/, 'Exercise '),
      }]
    })
  }, [mine, roomId, student, owner])

  const rows = received.map(row => {
    let read = opened.has(row.id)
    try { read ||= localStorage.getItem(prefix + row.id) === '1' } catch { /* Private browsing keeps this session's reads. */ }
    return { ...row, unread: !read }
  })
  const open = (id: string) => {
    if (book.isDisposed || mine.isDisposed) return
    const bounds = mine.getShapePageBounds(id as TLShapeId)
    if (!bounds) return
    // The overlay mirrors the document camera. Its transport and Reply are
    // interactive on the reader's own layer when that layer is the target.
    targetMine()
    mine.select(id as TLShapeId)
    book.zoomToBounds(bounds, { targetZoom: Math.max(1, book.getZoomLevel()), inset: 96 })
    setOpened(previous => new Set(previous).add(id))
    try { localStorage.setItem(prefix + id, '1') } catch { /* Retain the in-memory read. */ }
  }
  return <StickyInbox className="classroom-sticky-inbox" rows={rows} onOpen={open} />
}
