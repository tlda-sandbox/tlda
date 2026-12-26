/**
 * Settings that hold an entry for each device, document or bot: how many keys
 * deep the parts are that change on their own. Every window keeps a copy from
 * when it last connected, which can be hours old. Saving a whole one of these
 * from there put back everything another window had changed since, so a window
 * sends only what it changed and the server puts that into what is saved.
 */
export const PREF_ENTRY_DEPTH = {
  'readability-profiles': 2, // device, then setting
  'fleet-layout-slots': 2, // device, then slot
  'known-devices': 1,
  'device-names': 1,
  'reading-positions': 1,
  'deck-display-depths': 1,
  'layout-permanent-guides': 1,
  'bot-self-check-enabled': 1,
  'bot-self-check-countdown-sec': 1,
}

/** One changed part: where it is and its new value, or only where it was if it is gone. */
/** @typedef {[path: string[]] | [path: string[], value: unknown]} PrefChange */

/** @returns {value is Record<string, unknown>} */
const isMap = value => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * What turns `before` into `after`.
 * @param {unknown} before
 * @param {unknown} after
 * @param {number} depth
 * @returns {PrefChange[]}
 */
export function prefChanges(before, after, depth) {
  const was = isMap(before) ? before : {}, now = isMap(after) ? after : {}
  /** @type {PrefChange[]} */
  const changes = []
  for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (!Object.hasOwn(now, key) || now[key] === undefined) changes.push([[key]])
    else if (depth > 1 && isMap(now[key]) && (isMap(was[key]) || !Object.hasOwn(was, key))) {
      changes.push(...prefChanges(was[key], now[key], depth - 1).map(([path, ...value]) => /** @type {PrefChange} */ ([[key, ...path], ...value])))
    } else if (JSON.stringify(was[key]) !== JSON.stringify(now[key])) changes.push([[key], now[key]])
  }
  return changes
}

/** @param {unknown} changes @returns {changes is PrefChange[]} */
export const arePrefChanges = changes => Array.isArray(changes) && changes.every(change =>
  Array.isArray(change) && (change.length === 1 || change.length === 2) &&
  Array.isArray(change[0]) && change[0].length > 0 && change[0].every(key => typeof key === 'string' && key !== '__proto__'))

/**
 * Puts changes into a saved value and returns the result.
 * @param {unknown} saved
 * @param {PrefChange[]} changes
 */
export function withPrefChanges(saved, changes) {
  const next = isMap(saved) ? structuredClone(saved) : {}
  for (const [path, ...value] of changes) {
    const last = path[path.length - 1]
    let at = next
    for (const key of path.slice(0, -1)) {
      if (!Object.hasOwn(at, key) || !isMap(at[key])) {
        if (!value.length) { at = {}; break } // nothing there to take away
        at[key] = {}
      }
      at = /** @type {Record<string, unknown>} */ (at[key])
    }
    if (value.length) at[last] = value[0]
    else delete at[last]
  }
  return next
}
