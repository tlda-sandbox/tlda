import { randomUUID } from 'node:crypto'

// Mail to a Gemini cloud agent that its first wake did not get read. The first
// attempt claims the event and is never repeated (cloud-machine-wake.mjs). These
// are further turns, one for everything still waiting, asked for only while
// some of it is unread, and only of a launcher that will type nothing unless it
// sees the conversation idle (`onlyIfIdle`; an older launcher refuses the field).
//
// Being read is only the reason to stop. Nothing here knows when a turn ends.

const MINUTE = 60_000
export const FOLLOW_UP_DELAYS_MS = [1, 2, 4, 8, 15].map(minutes => minutes * MINUTE)
export const FOLLOW_UP_LIMIT_MS = 60 * MINUTE

// Refusals that pass by themselves. Any other needs a person.
const PASSING = new Set(['conversation-busy', 'workspace-start-in-progress', 'launcher-offline', 'invalid-launch-request'])

export function createAgyFollowUp({ route, fleetStore, startAgy, tell, setTimer = setTimeout, now = Date.now, log = console.warn }) {
  // agent id -> { events: Map(event id -> when first tried), step }
  const following = new Map()

  function schedule(agentId, entry) {
    const delay = FOLLOW_UP_DELAYS_MS[Math.min(entry.step++, FOLLOW_UP_DELAYS_MS.length - 1)]
    setTimer(() => check(agentId, entry).catch(error => {
      log(`[agy-follow-up] ${agentId}: ${error.message}`)
      schedule(agentId, entry)
    }), delay)?.unref?.()
  }

  async function giveUp(agentId, entry, eventIds, why, code) {
    const name = (await fleetStore.getAgent(agentId))?.friendly_name || agentId
    for (const eventId of eventIds) {
      entry.events.delete(eventId)
      const event = await fleetStore.getEventById(eventId)
      // Preserve the first attempt's receipt while keeping a refused
      // follow-up from being scheduled again on restart.
      if (code === 'daily-limit' && event?.metadata?.hosted_dispatch?.[agentId]) {
        await fleetStore.updateEventMetadata(eventId, { hosted_dispatch: { [agentId]: { followUpCode: code } } })
      }
      // tlda's own notice about a task is news for whoever gave the task.
      const task = event?.from === 'fleet:tlda' && event.task_id ? await fleetStore.getTask(event.task_id) : null
      const to = event?.from === 'fleet:tlda' ? task?.delegated_by : event?.from
      const what = task ? `the update to task ${task.id}` : `your message #${eventId}`
      if (to && to !== agentId) await tell(to, `**\`${name}\` has not read ${what}.** ${why} It is still in its inbox.`,
        { type: 'agy_unread', agent_id: agentId, event_id: eventId })
    }
  }

  async function check(agentId, entry) {
    for (const eventId of entry.events.keys()) {
      if (!await fleetStore.isUnreadPending(eventId, agentId)) entry.events.delete(eventId)
    }
    const late = [...entry.events].filter(([, at]) => now() - at >= FOLLOW_UP_LIMIT_MS).map(([eventId]) => eventId)
    await giveUp(agentId, entry, late, `tlda kept trying for an hour${entry.last ? `; the last try: ${entry.last}` : ''}.`)
    if (entry.events.size) {
      const target = await route(agentId)
      const result = target?.resume && !target.problem
        ? await startAgy({ ...target.resume, onlyIfIdle: true }, randomUUID())
        : { state: 'refused', reason: target?.problem || 'it is no longer routed to a Gemini cloud machine' }
      entry.last = result.reason || result.state
      if (result.state === 'refused' && !PASSING.has(result.code)) {
        const why = result.code === 'daily-limit' ? result.reason : `It cannot be woken: ${result.reason}.`
        await giveUp(agentId, entry, [...entry.events.keys()], why, result.code)
      }
    }
    if (entry.events.size) schedule(agentId, entry)
    else following.delete(agentId)
  }

  return function follow(agentId, eventId, dispatch, at = now()) {
    const entry = following.get(agentId)
    if (dispatch?.code === 'daily-limit' || dispatch?.followUpCode === 'daily-limit') {
      // A manual wake may have replaced an offline receipt already being followed.
      entry?.events.delete(eventId)
      return
    }
    if (entry) {
      entry.events.set(eventId, entry.events.get(eventId) ?? at)
      entry.step = 0
      return
    }
    const started = { events: new Map([[eventId, at]]), step: 0 }
    following.set(agentId, started)
    schedule(agentId, started)
  }
}
