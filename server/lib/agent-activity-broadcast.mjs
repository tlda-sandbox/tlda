// When to tell open windows that an agent was active.
//
// The Agents panel shows and sorts by how long ago that was, in whole minutes.
// While the activity it shows is under a minute old, newer activity looks the
// same, so the agent's row waits; otherwise it goes at once. It waits less than
// the full minute: news arriving just as the minute ends lets the panel call a
// busy agent idle for a moment, and move it down the list. The spare seconds are
// for delivery, and for a reader's clock that is a little ahead. The last
// activity always gets out, and a busy agent costs about one row a minute.
export const ACTIVITY_WAITS_MS = 45_000

export function createActivityBroadcast(send, { now = Date.now, setTimer = setTimeout } = {}) {
  const shown = new Map() // agent -> the time of the activity open windows have
  const waiting = new Map() // agent -> the time of its newest activity since
  return agentId => {
    if (!agentId) return
    const at = now()
    if (waiting.has(agentId)) { waiting.set(agentId, at); return }
    const left = (shown.get(agentId) ?? -Infinity) + ACTIVITY_WAITS_MS - at
    if (left <= 0) { shown.set(agentId, at); send(agentId); return }
    waiting.set(agentId, at)
    setTimer(() => {
      shown.set(agentId, waiting.get(agentId))
      waiting.delete(agentId)
      send(agentId)
    }, left)?.unref?.()
  }
}
