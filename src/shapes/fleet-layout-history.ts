import type { Editor, TLRecord, TLShape } from 'tldraw'
import type { RecordsDiff } from '@tldraw/store'

type HistoryEntry = { type: 'stop'; id: string } | { type: 'diff'; diff: RecordsDiff<TLRecord> }
type HistoryStack = { length: number; head: HistoryEntry | null; tail: HistoryStack; push(entry: HistoryEntry): HistoryStack }
type EditorHistory = {
  flushPendingDiff(): void
  stacks: { update(fn: (stacks: { undos: HistoryStack; redos: HistoryStack }) => { undos: HistoryStack; redos: HistoryStack }): unknown }
}

/**
 * Carry panels in undo and redo history to the document the layout moved to.
 *
 * Undo restores a panel's whole record, position included. The move between
 * documents is kept off the undo stack, so without this, undoing anything done
 * to a panel earlier, even an edit to its filter, puts it back beside the
 * document you left. A closed panel has the same problem when undo reopens it.
 *
 * `move` returns the record as it would be beside the new document, or the same
 * record when it is not a panel of this layout.
 */
export function movePanelsInHistory(editor: Editor, move: (shape: TLShape) => TLShape) {
  const history = (editor as unknown as { history: EditorHistory }).history
  history.flushPendingDiff()

  const moveRecord = <R extends TLRecord>(record: R): R => (
    record.typeName === 'shape' ? move(record as TLShape) as R : record
  )
  const moveEntry = (entry: HistoryEntry): HistoryEntry => {
    if (entry.type === 'stop') return entry
    let changed = false
    const moved = <R extends TLRecord>(record: R): R => {
      const next = moveRecord(record)
      if (next !== record) changed = true
      return next
    }
    const { added, removed, updated } = entry.diff
    const diff = {
      added: Object.fromEntries(Object.entries(added).map(([id, record]) => [id, moved(record)])),
      removed: Object.fromEntries(Object.entries(removed).map(([id, record]) => [id, moved(record)])),
      updated: Object.fromEntries(Object.entries(updated).map(([id, [from, to]]) => [id, [moved(from), moved(to)]])),
    } as RecordsDiff<TLRecord>
    return changed ? { type: 'diff', diff } : entry
  }
  const moveStack = (stack: HistoryStack): HistoryStack => {
    const entries: HistoryEntry[] = []
    let rest = stack
    for (; rest.head; rest = rest.tail) entries.push(rest.head)
    return entries.reduceRight((next, entry) => next.push(moveEntry(entry)), rest)
  }
  history.stacks.update(({ undos, redos }) => ({ undos: moveStack(undos), redos: moveStack(redos) }))
}
