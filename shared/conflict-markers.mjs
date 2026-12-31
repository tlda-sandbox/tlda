/**
 * Whether text holds git's conflict markers. They stand at the start of a line,
 * and a conflict always has the first and last kind. A row of equals signs does
 * not count: papers rule off sections with `% =======`, and Markdown underlines
 * headings with it.
 */
export function hasConflictMarkers(text) {
  return /^(?:<{7}|>{7})(?: |\r?$)/m.test(text)
}
