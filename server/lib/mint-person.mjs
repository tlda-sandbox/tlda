// Who a new agent is for: the person a caller names, else the person calling.
// The daemon uses it to pick that person's Claude account (daemon.yaml
// accounts.claude.people). An agent that names nobody sends nothing, and the
// daemon passes on the person its own start recorded.
export async function mintPerson({ requested, caller, fleetStore }) {
  const name = typeof requested === 'string' ? requested.trim() : requested
  if (name == null || name === '') return caller?.human ? caller.id : undefined
  if (typeof name !== 'string') throw new Error(`mint.for must be a person's name or fleet id, got ${JSON.stringify(name)}`)
  const found = await fleetStore.findAgent(name)
  if (!found) throw new Error(`mint.for: no one named ${JSON.stringify(name)}`)
  if (!found.human) throw new Error(`mint.for must be a person; ${JSON.stringify(name)} is the agent ${found.id}`)
  return found.id
}
