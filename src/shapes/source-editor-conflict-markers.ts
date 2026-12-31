import type { ChangeSet, Text } from '@codemirror/state'
import { hasConflictMarkers } from '../../shared/conflict-markers.mjs'

export { hasConflictMarkers }

// If the previous document was clear, a new marker must stand on a line the
// change touched (including the join left by a deletion).
export function conflictMarkersAfterChanges(previous: boolean, changes: ChangeSet, doc: Text) {
  if (changes.empty) return previous
  if (previous) return hasConflictMarkers(doc.toString())
  let found = false
  changes.iterChangedRanges((_from, _to, from, to) => {
    if (!found) found = hasConflictMarkers(doc.sliceString(doc.lineAt(from).from, doc.lineAt(to).to))
  })
  return found
}
