import type { AvailableSpawnModels } from './useAvailableSpawnModels'

export type ModelRow = AvailableSpawnModels['models'][number]

/** Every model once, as the first machine that has it lists it. */
export function everyModel(byMachine: ReadonlyMap<string, readonly ModelRow[]>, first: string | null): ModelRow[] {
  const order = [...byMachine.keys()].sort((a, b) => Number(b === first) - Number(a === first))
  const seen = new Map<string, ModelRow>()
  for (const machine of order) for (const model of byMachine.get(machine)!) if (!seen.has(model.alias)) seen.set(model.alias, model)
  return [...seen.values()]
}

/** The machines that have a model, in the order given. */
export function machinesWith(model: string, machines: readonly string[], byMachine: ReadonlyMap<string, readonly ModelRow[]>): string[] {
  return machines.filter(machine => byMachine.get(machine)?.some(row => row.alias === model))
}
