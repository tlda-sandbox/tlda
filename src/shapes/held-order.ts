import { useMemo, useRef } from 'react'

/**
 * Rows already shown keep the order they were shown in; rows new to the list
 * take the place the current order gives them. Values are not touched: every
 * row is the current one, only its position is held.
 */
export function heldOrder<T>(held: readonly string[] | null | undefined, current: readonly T[], idOf: (row: T) => string, arrivals: 'sorted' | 'append' = 'sorted'): T[] {
  if (!held?.length) return [...current]
  const rank = new Map(held.map((id, i) => [id, i]))
  const kept = current.filter(row => rank.has(idOf(row))).sort((a, b) => rank.get(idOf(a))! - rank.get(idOf(b))!)
  if (arrivals === 'append') return kept.concat(current.filter(row => !rank.has(idOf(row))))
  let next = 0
  return current.map(row => (rank.has(idOf(row)) ? kept[next++] : row))
}

/**
 * The rows to show while a list has to stay where it is under a pointer: every
 * row already shown keeps its place, even one the list has since dropped, and
 * new ones go at the end. A change of `resetKey` starts the list again.
 */
export function useHeldRows<T>(current: readonly T[], holding: boolean, resetKey: string, idOf: (row: T) => string): T[] {
  const heldRef = useRef<{ key: string; rows: readonly T[] }>({ key: resetKey, rows: [] })
  return useMemo(() => {
    const held = holding && heldRef.current.key === resetKey ? heldRef.current.rows : []
    const now = new Map(current.map(row => [idOf(row), row]))
    const shown = held.map(row => now.get(idOf(row)) ?? row)
    const ids = new Set(held.map(idOf))
    for (const row of current) if (!ids.has(idOf(row))) shown.push(row)
    heldRef.current = { key: resetKey, rows: shown }
    return shown
  }, [current, holding, resetKey, idOf])
}

/**
 * The order to show while a person is interacting with a list: held while
 * `holding`, passive otherwise. A change of `resetKey` (an explicit sort) is
 * taken at once even while holding; filter edits change which rows match
 * without reshuffling the ones that already did.
 */
// `idOf` must be stable (a module-level function), or every render recomputes.
export function useHeldOrder<T>(current: readonly T[], holding: boolean, resetKey: string, idOf: (row: T) => string, arrivals: 'sorted' | 'append' = 'sorted'): T[] {
  const heldRef = useRef<{ key: string; ids: string[] } | null>(null)
  return useMemo(() => {
    const previous = heldRef.current
    const shown = holding && previous && previous.key === resetKey ? heldOrder(previous.ids, current, idOf, arrivals) : [...current]
    heldRef.current = { key: resetKey, ids: shown.map(idOf) }
    return shown
  }, [current, holding, resetKey, idOf, arrivals])
}
