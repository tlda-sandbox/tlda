/**
 * Whether a first visit is still finding the document it will land on.
 *
 * A first visit opens on the built document, reads the project's document list,
 * and then moves to the first declared root, which can be a screenful or 90,000
 * px away. Panels are laid out beside the document in view, so a layout made
 * before that move is left behind by it.
 */
const landing = new WeakSet<object>()
const listeners = new Set<() => void>()

export function beginFirstLanding(editor: object) {
  landing.add(editor)
  for (const listener of listeners) listener()
}

export function endFirstLanding(editor: object) {
  if (!landing.delete(editor)) return
  for (const listener of listeners) listener()
}

export function isFirstLanding(editor: object) {
  return landing.has(editor)
}

export function subscribeFirstLanding(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
