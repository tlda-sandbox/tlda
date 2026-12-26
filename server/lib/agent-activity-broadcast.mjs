// When to tell open windows that an agent was active.
//
// The Agents panel shows and sorts by how long ago that was, in whole minutes,
// so an agent's row is sent at most once a minute: at once when its last one is
// older than that, and otherwise when the minute is up. The last activity
// always gets out, and a busy agent costs one row a minute.
export const ACTIVITY_SHOWN_EVERY_MS = 60_000

export function createActivityBroadcast(send, { now = Date.now, setTimer = setTimeout } = {}) {
  const sentAt = new Map()
  const waiting = new Set()
  const sendNow = agentId => { sentAt.set(agentId, now()); send(agentId) }
  return agentId => {
    if (!agentId || waiting.has(agentId)) return
    const left = (sentAt.get(agentId) ?? -Infinity) + ACTIVITY_SHOWN_EVERY_MS - now()
    if (left <= 0) { sendNow(agentId); return }
    waiting.add(agentId)
    setTimer(() => { waiting.delete(agentId); sendNow(agentId) }, left)?.unref?.()
  }
}
