import { TIMER_MAX_RECIPIENTS, timerAddress } from './timer-routing.mjs'

// How often whoever set a timer is told, again, that nobody is getting it.
const UNDELIVERED_REMINDER_MS = 12 * 60 * 60 * 1000

export function timerFirePatch({ to, now = new Date().toISOString() }) {
  return {
    pending: false,
    state: 'fired',
    timer_fire_notified_to: to,
    timer_fire_notified_at: now,
  }
}

export function timerCancelPatch({ now = new Date().toISOString() } = {}) {
  return {
    pending: false,
    state: 'cancelled',
    timer_cancelled_at: now,
  }
}

export function timerFireBroadcast({ event, to, metadataPatch, message }) {
  return {
    id: Number(event.id),
    event_id: Number(event.id),
    type: event.type || 'timer',
    from: event.from || null,
    to,
    from_id: event.from || null,
    recipients: to ? [to].flat() : [],
    text: message || event.text || event.metadata?.message || 'Timer fired',
    metadata: {
      ...(event.metadata || {}),
      ...metadataPatch,
    },
    metadata_patch: metadataPatch,
  }
}

function timerTarget(event) {
  return event?.to || event?.recipients?.[0] || event?.from || null
}

export class ServerTimerScheduler {
  constructor({
    store,
    broadcast,
    notify,
    // The living agents an address matches at this moment.
    holdersOf = async () => [],
    now = () => Date.now(),
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  }) {
    this.store = store
    this.broadcast = broadcast
    this.notify = notify
    this.holdersOf = holdersOf
    this.now = now
    this.setTimeoutFn = setTimeoutFn
    this.clearTimeoutFn = clearTimeoutFn
    this.timer = null
    this.refreshGeneration = 0
  }

  // start/refresh/fire/cancel are async because each reads or claims through
  // the store, which is a worker round trip now.
  async start() {
    await this.refresh()
  }

  stop() {
    this.refreshGeneration++
    if (this.timer) this.clearTimeoutFn(this.timer)
    this.timer = null
  }

  async refresh() {
    this.stop()
    const generation = this.refreshGeneration
    const pending = (await this.store.listPendingTimerEvents()) || []
    const nowMs = this.now()
    const overdue = []
    const future = []
    for (const event of pending) {
      const fireAtMs = Date.parse(event.metadata?.fire_at || '')
      if (!Number.isFinite(fireAtMs)) continue
      if (fireAtMs <= nowMs) overdue.push(event)
      else future.push({ event, fireAtMs })
    }
    for (const event of overdue.sort((a, b) => Date.parse(a.metadata.fire_at) - Date.parse(b.metadata.fire_at) || a.id - b.id)) {
      await this.fire(event.id, { scheduledFireAt: event.metadata.fire_at })
    }
    // An overdue fire can refresh again after rearming its row. Only the
    // latest refresh can install a timeout from its snapshot.
    if (future.length && generation === this.refreshGeneration) {
      future.sort((a, b) => a.fireAtMs - b.fireAtMs || a.event.id - b.event.id)
      const delay = Math.max(0, future[0].fireAtMs - this.now())
      // A refresh that throws is reported rather than becoming an unhandled
      // rejection. The promise is RETURNED rather than dropped: setTimeout
      // ignores it, so returning costs nothing, and it means a caller holding
      // the callback — a test harness with a fake clock, in practice — can wait
      // for the refresh instead of racing it.
      this.timer = this.setTimeoutFn(
        () => {
          if (generation !== this.refreshGeneration) return
          return this.refresh().catch(e => console.error(`[timer-scheduler] refresh failed: ${e?.message || e}`))
        },
        delay,
      )
      this.timer?.unref?.()
    }
  }

  async fire(eventId, { message, scheduledFireAt = null } = {}) {
    const event = await this.store.getEventById(Number(eventId))
    if (!event) return { ok: false, error: `timer fired event ${eventId} not found` }
    const { to, targets, problem } = await this.targetsOf(event)
    if (!targets.length && !problem) return { ok: false, error: `timer fired event ${eventId} has no target` }
    if (scheduledFireAt !== null && (!event.metadata?.pending || event.metadata.fire_at !== scheduledFireAt)) {
      return { ok: true, to, notified: false, duplicate: true }
    }
    const nowMs = this.now()
    const taskId = event.metadata?.task_id
    if (event.metadata?.task_expiry && taskId) {
      await this.store.retractTask?.(taskId, { retractedBy: 'timer' })
      return this.cancel(eventId, { scheduledFireAt })
    }
    const expiresAtMs = Date.parse(event.metadata?.expires_at || '')
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs) return this.cancel(eventId, { scheduledFireAt })
    if (taskId) {
      const task = await this.store.getTask?.(taskId)
      if (!task || ['done', 'retracted'].includes(task.status)) return this.cancel(eventId, { scheduledFireAt })
    }
    const metadataPatch = timerFirePatch({ to, now: new Date(nowMs).toISOString() })
    const toldAtMs = Date.parse(event.metadata?.undelivered_told_at || '')
    const tell = problem && !(nowMs - toldAtMs < UNDELIVERED_REMINDER_MS)
    if (tell) metadataPatch.undelivered_told_at = metadataPatch.timer_fire_notified_at
    else if (!problem && event.metadata?.undelivered_told_at) metadataPatch.undelivered_told_at = null
    const claimed = await this.store.claimTimerTerminal(Number(eventId), {
      to: targets,
      metadataPatch,
      unread: true,
      scheduledFireAt,
    })
    if (!claimed) return { ok: true, to, notified: false, duplicate: true }
    this.broadcast?.('event-update', timerFireBroadcast({ event, to, metadataPatch, message }))
    const fired = { ...event, metadata: { ...(event.metadata || {}), ...metadataPatch } }
    const wakeResults = await Promise.all(targets.map(target => this.notify?.({ to: target, event: fired, message })))
    // Accepted by the broker; the agent's MCP acknowledges it afterwards.
    const notified = wakeResults.length > 0 && wakeResults.every(result => result?.ok === true)
    if (tell) {
      // Whatever happens here, a repeating timer still has to be set again.
      await this.tellSetter(event, problem, metadataPatch.timer_fire_notified_at)
        .catch(e => console.error(`[timer-scheduler] timer ${event.id}: could not tell ${event.from}: ${e?.message || e}`))
    }
    const repeatSeconds = Number(event.metadata?.repeat_seconds)
    if (Number.isFinite(repeatSeconds) && repeatSeconds > 0) {
      const nextFireAt = new Date(nowMs + repeatSeconds * 1000).toISOString()
      const nextFireMs = Date.parse(nextFireAt)
      if (!Number.isFinite(expiresAtMs) || nextFireMs < expiresAtMs) {
        const repeatPatch = {
          pending: true,
          state: 'pending',
          fire_at: nextFireAt,
          last_fired_at: metadataPatch.timer_fire_notified_at,
        }
        await this.store.updateEventMetadata?.(Number(eventId), repeatPatch)
        this.broadcast?.('event-update', {
          ...timerFireBroadcast({ event, to, metadataPatch: repeatPatch, message }),
          text: event.text || `⏱ ${event.metadata?.message || message || 'Timer'}`,
        })
        const taskState = await this.store.getTaskDeliveryState?.(taskId)
        if (taskState?.event?.id) {
          const taskPatch = { next_fire_at: nextFireAt }
          await this.store.updateEventMetadata?.(Number(taskState.event.id), taskPatch)
          this.broadcast?.('event-update', {
            id: Number(taskState.event.id),
            event_id: Number(taskState.event.id),
            metadata_patch: taskPatch,
          })
          // Chat panels are server-fed subscription buffers, so the event-update
          // broadcast above cannot reach them: their only inputs are filter-event
          // and filter-events. This sends the updated delegate row through that
          // intake so a panel holding it stops showing a stale next_fire_at.
          //
          // updateOnly, because the row carries its ORIGINAL id and timestamp.
          // The upsert this comment used to promise is only in-place for a panel
          // that already holds the row; for one that does not, this inserted an
          // hours-old event that strict timestamp ordering sorted above
          // everything, so the panel's head became a timestamp nothing had
          // fetched. Caught on the wire on 2026-08-12: this seat's own 15-minute
          // heartbeat, created 08:03:36Z, delivered live at 16:03:38Z with
          // lateBySec 28802 — the age of the row, growing by exactly one repeat
          // interval per fire. It read as a truncation boundary and cost three
          // agents six hours.
          this.broadcast?.('fleet-event', {
            ...taskState.event,
            metadata: { ...(taskState.event.metadata || {}), ...taskPatch },
          }, { updateOnly: true })
        }
        await this.refresh()
        return { ok: true, to, notified, recurring: true, next_fire_at: nextFireAt }
      }
    }
    return { ok: true, to, notified, recurring: false }
  }

  async targetsOf(event) {
    const address = timerAddress(event)
    if (!address) {
      const to = timerTarget(event)
      return { to, targets: to ? [to] : [] }
    }
    if (address === 'me') return { to: event.from, targets: event.from ? [event.from] : [] }
    let targets
    // One timer's address must not hold up the rest of the schedule.
    try { targets = await this.holdersOf(address) } catch (e) { return { to: null, targets: [], problem: `${JSON.stringify(address)} could not be looked up (${e?.message || e})` } }
    if (targets.length > TIMER_MAX_RECIPIENTS) {
      return { to: null, targets: [], problem: `${JSON.stringify(address)} now reaches ${targets.length} agents, more than the ${TIMER_MAX_RECIPIENTS} a timer can` }
    }
    if (!targets.length) return { to: null, targets, problem: `Nobody matches ${JSON.stringify(address)}` }
    return { to: targets.length === 1 ? targets[0] : targets, targets }
  }

  // A timer nobody got is told to whoever set it, as a timer of its own: the
  // inbox shows an event's text, and the original's is not about this.
  async tellSetter(event, problem, firedAt) {
    const text = `⏱ ${problem}, so this timer (#${event.id}) reached no one else: ${event.metadata?.message || event.text || 'Timer'}`
    console.error(`[timer-scheduler] timer ${event.id}: ${problem}; telling ${event.from || 'nobody: it has no sender'}`)
    if (!event.from) return
    const message = text.slice(2)
    const notice = await this.store.share({
      type: 'timer', from: event.from, to: event.from, text,
      metadata: { pending: true, message, undelivered_timer: Number(event.id) },
    })
    // Only a firing makes a timer unread.
    const metadataPatch = timerFirePatch({ to: event.from, now: firedAt })
    await this.store.claimTimerTerminal(Number(notice.id), { to: event.from, metadataPatch, unread: true })
    await this.notify?.({ to: event.from, event: { ...notice, metadata: { ...notice.metadata, ...metadataPatch } }, message })
  }

  async cancel(eventId, { scheduledFireAt = null } = {}) {
    const event = await this.store.getEventById(Number(eventId))
    if (!event) return { ok: false, error: `timer cancelled event ${eventId} not found` }
    const to = timerTarget(event)
    const metadataPatch = timerCancelPatch({ now: new Date(this.now()).toISOString() })
    const claimed = await this.store.claimTimerTerminal(Number(eventId), {
      to,
      metadataPatch,
      unread: false,
      scheduledFireAt,
    })
    if (!claimed) return { ok: true, to, notified: false, duplicate: true }
    this.broadcast?.('event-update', {
      id: Number(eventId),
      event_id: Number(eventId),
      type: event.type || 'timer',
      from: event.from || null,
      to,
      from_id: event.from || null,
      recipients: to ? [to] : [],
      text: event.text || event.metadata?.message || 'Timer cancelled',
      metadata: {
        ...(event.metadata || {}),
        ...metadataPatch,
      },
      metadata_patch: metadataPatch,
    })
    await this.refresh()
    return { ok: true, to, notified: false }
  }
}
