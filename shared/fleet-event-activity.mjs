const USAGE_LIMIT_REFUSAL_RE = /^You['’]ve hit your (?:session|usage|weekly|\d+-hour) limit\b/i

export function parsedMetadata(metadata) {
  if (typeof metadata !== 'string') return metadata
  try { return JSON.parse(metadata) } catch { return null }
}

/** The roster and chat must recognize the same recorded refusal. */
export function isUsageLimitRefusal(type, metadata, text) {
  // The terminal may report the same refusal before or after the transcript.
  if (type === 'terminal_attention') return /^out of credits(?::|$)/i.test(String(text || ''))
  return type === 'activity'
    && parsedMetadata(metadata)?.tool === '_text'
    && USAGE_LIMIT_REFUSAL_RE.test(String(text || '').trim())
}

/** The sender acted; receipt, reconnects and synthetic reports are not activity. */
export function isActualFleetActivity(type, metadata, text, from) {
  metadata = parsedMetadata(metadata)
  // The app publishes build results and daemon notices as fleet:tlda.
  // Mailbox completions and terminal observations can carry a real agent's
  // identity even while that agent is asleep.
  if (from === 'fleet:tlda' || type === 'terminal_attention' || metadata?.type === 'mailbox_complete') return false
  if (type === 'timer' && metadata?.undelivered_timer) return false
  return type !== 'login' && !metadata?.synthetic && !isUsageLimitRefusal(type, metadata, text)
}
