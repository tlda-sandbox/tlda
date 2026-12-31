/**
 * Where a paper's ribbon keeps its marks: on its shape's `meta`, each person's
 * under a key of their own. Sync merges keys one by one, so two people marking
 * at once both keep what they did, and nobody writes anybody else's.
 */
const PREFIX = 'marks:'

export const isMarksKey = key => key.startsWith(PREFIX)

/** Everybody's marks, oldest first. */
export function marksOf(meta) {
  return Object.entries(meta ?? {}).filter(([key, marks]) => isMarksKey(key) && Array.isArray(marks)).flatMap(([, marks]) => marks).sort((a, b) => a.at - b.at)
}

/** `meta` with one person's marks as `change` leaves them. */
export function withMarks(meta, person, change) {
  const key = PREFIX + person
  return { ...meta, [key]: change(Array.isArray(meta?.[key]) ? meta[key] : []) }
}

/** `next` with everybody's marks but `person`'s as they are in `now`: an undo restores a whole record, and only that person's part of it is theirs to restore. */
export function keepOthersMarks(now, next, person) {
  const own = PREFIX + person, kept = { ...next }
  for (const key of new Set([...Object.keys(now ?? {}), ...Object.keys(next ?? {})])) {
    if (!isMarksKey(key) || key === own || kept[key] === now?.[key]) continue
    if (now?.[key] === undefined) delete kept[key]
    else kept[key] = now[key]
  }
  return kept
}
