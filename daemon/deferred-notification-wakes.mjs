// Deferred notification wakes.
//
// A notification to an agent with no reader asks this machine for a wake
// (daemon/notification-symptom-action.mjs). At a full agent cap that wake is
// refused, and a refused wake used to be the end of it: nothing started the
// agent when a slot freed, so its mail waited for some later notification to
// arrive while a slot happened to be free. Here a refused notification wake is
// kept and served when a slot frees. Only notification wakes are deferred; a
// mint, an explicit wake or a spawn is still declined, not deferred.
//
// The lifecycle:
//   created  when a notification wake is refused at the cap; one per agent
//   updated  a later notice renews eligibility without changing queue order
//   served   oldest first, one per free slot, when a census finds slots free
//   dropped  when the agent runs by other means (another wake of it, or its
//            session seen alive, which is also how its mail gets read), when
//            the notice is older than the wake age limit, when its wake fails
//            for any reason but the cap (a retired or dead agent), or when the
//            daemon restarts (kept in memory only; the next notification
//            defers again)
// Each step is logged with its reason.
import { agentCapEvidence } from './agent-cap.mjs'

export const DEFERRED_WAKE_CAUSE = 'deferred notification wake'

export function createDeferredNotificationWakes({
  census,
  wake,
  checkPressure = null,
  sessionOf = () => null,
  maxAgeMs = () => null,
  now = Date.now,
  log = () => {},
}) {
  const pending = new Map() // agent id -> { deferredAt, observedAt }, in insertion (oldest-first) order
  let serving = false

  function drop(agentId, reason) {
    if (!pending.delete(agentId)) return false
    log(`deferred notification wake dropped: agent=${agentId} reason=${reason}`)
    return true
  }

  function noticeTime(entry) {
    const seen = Date.parse(entry.observedAt)
    return Number.isFinite(seen) ? seen : entry.deferredAt
  }

  function refreshIfPending(agentId, observedAt, notice) {
    const entry = pending.get(agentId)
    if (!entry) return false
    // As at initial admission, an undated notification is current at receipt.
    if (!Number.isFinite(Date.parse(observedAt))) observedAt = new Date(now()).toISOString()
    if (Date.parse(observedAt) > noticeTime(entry)) {
      entry.observedAt = observedAt
      if (notice) entry.notice = notice
    }
    return true
  }

  function stale(entry) {
    const limit = maxAgeMs()
    if (!limit) return false
    return now() - noticeTime(entry) > limit
  }

  return {
    has: agentId => pending.has(agentId),
    refreshIfPending,
    size: () => pending.size,
    entries: () => [...pending.entries()].map(([agentId, entry]) => ({ agentId, ...entry })),

    defer(agentId, { observedAt = null, census, reason = null, notice } = {}) {
      if (!agentId || refreshIfPending(agentId, observedAt, notice)) return false
      pending.set(agentId, { deferredAt: now(), observedAt, ...(reason ? { reason } : {}), ...(notice ? { notice } : {}) })
      if (reason) {
        log(`deferred notification wake created: agent=${agentId} queued=${pending.size} reason=${reason}`)
      } else {
        log(`deferred notification wake created: agent=${agentId} awake=${census?.awake ?? '?'} cap=${census?.cap ?? '?'} queued=${pending.size}`
          + (census ? agentCapEvidence(census) : ''))
      }
      return true
    },

    // Another wake of the agent ran: the deferred one is no longer needed.
    noteWoken(agentId, cause) {
      if (cause === DEFERRED_WAKE_CAUSE) return
      drop(agentId, `woken another way (${cause})`)
    },

    drop,

    // One census, then serve what it allows. Runs only with something pending.
    async serve() {
      if (!pending.size || serving) return { served: 0 }
      serving = true
      try {
        if (checkPressure) {
          const pressure = await checkPressure()
          if (pressure?.probed && pressure.raised) {
            log(`deferred notification wakes held (${pending.size} queued): host memory pressure is raised `
              + `(kern.memorystatus_vm_pressure_level=${pressure.level} [${pressure.label || 'raised'}], observed at ${pressure.observedAt})`)
            return { served: 0, heldByPressure: true, pressure }
          }
        }
        const state = await census()
        if (!state?.probed) return { served: 0 }
        const alive = new Set(state.names || [])
        let free = state.cap === null || state.cap === undefined ? Infinity : state.cap - state.awake
        let served = 0
        for (const [agentId, entry] of [...pending]) {
          // Earlier launches can take minutes. Recheck the same queue entry
          // immediately before its attempt, including drops during that wait.
          if (pending.get(agentId) !== entry) continue
          const session = sessionOf(agentId)
          if (session && alive.has(session)) {
            drop(agentId, `running (session ${session} alive)`)
            continue
          }
          if (stale(entry)) {
            drop(agentId, `stale (notice older than ${Math.round(maxAgeMs() / 60000)}m)`)
            continue
          }
          if (free <= 0) continue
          // Keep the entry in place while the launch awaits a slot. Another
          // notice can renew it, or an independent wake can satisfy it.
          const attemptedAt = noticeTime(entry)
          try {
            const result = await wake(agentId, entry.notice)
            if (pending.get(agentId) === entry) pending.delete(agentId)
            served++
            free--
            log(`deferred notification wake served: agent=${agentId} waited=${Math.round((now() - entry.deferredAt) / 1000)}s`
              + (result?.alreadyAlive ? ' (already running)' : ''))
          } catch (error) {
            const full = error?.code === 'cap-refused'
            const pressured = error?.code === 'memory-pressure-held'
            if (full) free = 0
            if (pending.get(agentId) !== entry) continue
            if (full) {
              log(`deferred notification wake kept: agent=${agentId} reason=cap-refused`
                + (error.census ? agentCapEvidence(error.census) : ''))
            } else if (pressured) {
              log(`deferred notification wake kept: agent=${agentId} reason=memory-pressure-held (${error.reason || error.message})`)
              break
            } else if (noticeTime(entry) > attemptedAt) {
              log(`deferred notification wake kept: agent=${agentId} reason=newer notice during failed wake: ${error?.message || error}`)
            } else {
              drop(agentId, `wake failed: ${error?.message || error}`)
            }
          }
        }
        return { served }
      } finally {
        serving = false
      }
    },
  }
}
