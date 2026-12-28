// Formatters for observer (subscription) notifications where the reader was
// NOT addressed on the message. Observer messages are not rows in `recipients`
// and do not appear in `inbox()`, so notifying an observer with
// `Check your inbox(). You have a message from ...` misleads it into acting on
// mail addressed to someone else and looking in an inbox that does not hold it.

export function formatAddressees(names = [], maxShown = 3) {
  const clean = (Array.isArray(names) ? names : [names]).filter(name => typeof name === 'string' && name.trim())
  if (!clean.length) return 'another agent'
  if (clean.length <= maxShown) return clean.join(', ')
  return `${clean.slice(0, maxShown).join(', ')} +${clean.length - maxShown} others`
}

export function formatObserverChatWakeText({ marker = '📬', fromName, toNames = [], eventId = null, preview = '' } = {}) {
  const sender = fromName || 'someone'
  const addressed = formatAddressees(toNames)
  const idPart = eventId != null ? `id:${eventId}; not in your inbox — read with thread({ message_id: ${eventId} })` : 'not in your inbox'
  return `${marker} [Subscription · not addressed to you] ${sender} → ${addressed} (${idPart})${preview ? `: ${preview}` : '.'}`
}

export function formatObserverBatchWakeText({ marker = '📬', fromName, toNames = [], count = 1, latestEventId = null, preview = '' } = {}) {
  if (!Number.isFinite(count) || count <= 1) {
    return formatObserverChatWakeText({ marker, fromName, toNames, eventId: latestEventId, preview })
  }
  const sender = fromName || 'someone'
  const addressed = formatAddressees(toNames)
  const detail = latestEventId != null
    ? `latest: ${sender} → ${addressed}, id:${latestEventId}; not in your inbox — read with thread({ message_id: ${latestEventId} })`
    : `latest: ${sender} → ${addressed}; not in your inbox`
  return `${marker} [Subscription · not addressed to you] ${count} subscribed messages (${detail})${preview ? `: ${preview}` : '.'}`
}
