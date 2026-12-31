// Use the same step identity as the release summary. A known fault is still
// a failure in the baseline, even when it does not block the release.
export function outcomes(rows) {
  const byName = new Map()
  for (const { check, screen, settings, steps, error } of rows) {
    if (error || !steps?.length) throw new Error(error || 'Empty case ' + check + '/' + screen)
    for (const step of steps) {
      const id = JSON.stringify([check, screen, settings, step.name])
      if (byName.has(id) || !step.name || typeof step.ok !== 'boolean') throw new Error('Ambiguous step ' + id)
      const problem = step.error || step.places?.find(place => place.problems?.length)?.problems[0]
      byName.set(id, { id, check, screen, settings, name: step.name, ok: step.ok, known: Boolean(step.knownFault), problem })
    }
  }
  if (!byName.size) throw new Error('No steps ran')
  return byName
}

export function regressions(previous, current) {
  return [...current.values()].filter(step => !step.ok && !step.known && previous.get(step.id)?.ok === true)
}

// Walk in commit order. An intermittent result or an absent step breaks
// attribution. The parent and first failure must each reproduce.
export function firstFailure(path, step, probe) {
  if (path.length < 2) return 'unchanged revision'
  const outcome = sha => probe(sha, step)?.get(step.id)?.ok
  if (outcome(path.at(-1)) !== false) return 'failure did not reproduce'
  for (let i = 1; i < path.length; i++) {
    const sha = path[i]
    const passed = i === path.length - 1 ? false : outcome(sha)
    if (passed === undefined) return 'step absent at ' + sha
    if (passed) continue
    if (i < path.length - 1 && outcome(sha) !== false) return 'intermittent failure at ' + sha
    if (outcome(path[i - 1]) !== true) return 'parent did not reproduce its pass at ' + path[i - 1]
    return 'first reproduced at ' + sha + ', parent passed at ' + path[i - 1]
  }
}
