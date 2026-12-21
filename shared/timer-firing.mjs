export function recurringTimerFiring(event) {
  const eventId = Number(event?.id)
  const firedAt = event?.metadata?.timer_fire_notified_at
  if (event?.type !== 'timer' || !(Number(event.metadata?.repeat_seconds) > 0)) return null
  if (!Number.isSafeInteger(eventId) || eventId <= 0 || typeof firedAt !== 'string' || !firedAt) return null
  return { event_id: eventId, fired_at: firedAt }
}

export function timerFiringNoticeId({ event_id, fired_at }) {
  return `timer:${event_id}:${fired_at}`
}
