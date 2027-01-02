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
export function isActualFleetActivity(type, metadata, text) {
  metadata = parsedMetadata(metadata)
  return type !== 'login' && !metadata?.synthetic && !isUsageLimitRefusal(type, metadata, text)
}
