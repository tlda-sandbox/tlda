// When to tell open windows that an agent was active.
//
// The Agents panel shows and sorts by how long ago that was, in whole minutes.
// While the activity it shows is under a minute old, newer activity looks the
// same, so the agent's row waits until that minute is up; otherwise it goes at
// once. The last activity always gets out, and a busy agent costs one row a
// minute.
export const ACTIVITY_SHOWN_EVERY_MS = 60_000

export function createActivityBroadcast(send, { now = Date.now, setTimer = setTimeout } = {}) {
  const shown = new Map() // agent -> the time of the activity open windows have
  const waiting = new Map() // agent -> the time of its newest activity since
  return agentId => {
    if (!agentId) return
    const at = now()
    if (waiting.has(agentId)) { waiting.set(agentId, at); return }
    const left = (shown.get(agentId) ?? -Infinity) + ACTIVITY_SHOWN_EVERY_MS - at
    if (left <= 0) { shown.set(agentId, at); send(agentId); return }
    waiting.set(agentId, at)
    setTimer(() => {
      shown.set(agentId, waiting.get(agentId))
      waiting.delete(agentId)
      send(agentId)
    }, left)?.unref?.()
  }
}
