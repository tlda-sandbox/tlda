/**
 * @template {{ key: string }} Row
 * @param {Row[]} newest
 * @param {Row[]} older
 */
export function mergeWheelRows(newest, older) {
  const keys = new Set(newest.map(row => row.key))
  return [...newest, ...older.filter(row => !keys.has(row.key))]
}

/**
 * Row zero returns to the current render. The other rows open their recorded builds.
 * @param {{ key: string, hash: string, timestamp: number }[]} history
 * @param {{ commitHash: string, buildReadyAt: number } | null} sentinel
 */
export function recordedWheelRows(history, sentinel) {
  if (!sentinel) return history
  const hash = sentinel.commitHash
  const timestamp = sentinel.buildReadyAt || history.find(row => row.hash === hash)?.timestamp || 0
  return mergeWheelRows([{ key: hash, hash, timestamp }], history)
}

/**
 * @template {{ key: string }} Row
 * @template {string} Source
 * @typedef {{ source: Source, rows: Row[], nextBefore: string | null }} WheelPage
 */

/**
 * Retain cached older rows while filling gaps, but advance from the end of
 * the contiguous history. A refreshed head can be more than one page away.
 *
 * @template {{ key: string }} Row
 * @template {string} Source
 * @param {WheelPage<Row, Source> | null} previous
 * @param {WheelPage<Row, Source>} page
 * @param {string | null} before
 * @returns {WheelPage<Row, Source>}
 */
export function mergeWheelPage(previous, page, before) {
  if (!previous || previous.source !== page.source) return page
  const cursorIndex = before === null ? -1 : previous.rows.findIndex(row => row.key === before)
  if (before !== null && cursorIndex < 0) return previous

  const prefix = previous.rows.slice(0, cursorIndex + 1)
  const received = [...prefix, ...page.rows]
  if (page.nextBefore === null) return { ...page, rows: received }

  const rows = mergeWheelRows(received, previous.rows.slice(cursorIndex + 1))
  if (before !== null) return { ...page, rows }

  const previousEnd = previous.nextBefore === null
    ? previous.rows.length - 1
    : previous.rows.findIndex(row => row.key === previous.nextBefore)
  const receivedKeys = new Set(page.rows.map(row => row.key))
  const overlaps = previous.rows.slice(0, previousEnd + 1).some(row => receivedKeys.has(row.key))
  const previousContinuesFarther = previous.nextBefore === null || !receivedKeys.has(previous.nextBefore)
  return {
    ...page,
    rows,
    nextBefore: overlaps && previousContinuesFarther ? previous.nextBefore : page.nextBefore,
  }
}
