import { useEffect, useMemo, useRef, useState } from 'react'
import { loadAvailableSpawnModels, type AvailableSpawnModels } from './useAvailableSpawnModels'
import type { ModelRow } from './model-machines'

export type MintPlaces = Record<string, { kind: string; models: Array<{ alias: string; options?: ModelRow['options'] }> }>

/**
 * Which models each machine has, so that a model can be chosen first and only its own
 * machines offered. The places outside the connected machines come with the list of
 * machines. `current` is the list the form already has; the others are asked once each
 * time the form opens, and the form never waits for them.
 */
export function useModelMachines({ userId, open, daemons, places, current }: {
  userId: string | null | undefined
  open: boolean
  daemons: readonly string[]
  places: MintPlaces
  current: AvailableSpawnModels
}): ReadonlyMap<string, readonly ModelRow[]> {
  const [lists, setLists] = useState<Record<string, ModelRow[]>>({})
  // Who was asked since the form opened. An answer for another person is dropped.
  const asked = useRef(new Set<string>())
  const asker = useRef(userId)
  const held = current.loading || current.error ? null : current.daemonKey
  useEffect(() => { asker.current = userId; asked.current.clear(); setLists({}) }, [userId])
  useEffect(() => { if (!open) asked.current.clear() }, [open])
  useEffect(() => { if (held) setLists(all => ({ ...all, [held]: current.models })) }, [held, current.models])
  const others = daemons.filter(machine => !Object.hasOwn(places, machine)).join('\0')
  useEffect(() => {
    // The form's own machine first: it is the one that somebody is waiting for.
    if (!open || !userId || !held) return
    asked.current.add(held)
    for (const machine of others ? others.split('\0') : []) {
      if (asked.current.has(machine)) continue
      asked.current.add(machine)
      loadAvailableSpawnModels(userId, { machine })
        .then(next => { if (asker.current === userId && !next.error) setLists(all => ({ ...all, [machine]: next.models })) })
        .catch(() => { asked.current.delete(machine) })
    }
  }, [open, userId, held, others])
  return useMemo(() => new Map(daemons.flatMap((machine): Array<[string, readonly ModelRow[]]> => {
    const models = lists[machine] || places[machine]?.models.map(model => ({ ...model, kind: places[machine].kind, options: model.options || {} }))
    return models ? [[machine, models]] : []
  })), [daemons.join('\0'), lists, places])
}
