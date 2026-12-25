// A timer's event id dates from when it was set, so by the time it fires a
// reader may have read far past it. Its notice is identified by the firing
// instead, or the reader would take it for mail it has already read.
export function firingOfTimer(event) {
  const eventId = Number(event?.id)
  const firedAt = event?.metadata?.timer_fire_notified_at
  if (event?.type !== 'timer') return null
  if (!Number.isSafeInteger(eventId) || eventId <= 0 || typeof firedAt !== 'string' || !firedAt) return null
  return { event_id: eventId, fired_at: firedAt }
}

export function timerFiringNoticeId({ event_id, fired_at }) {
  return `timer:${event_id}:${fired_at}`
}
