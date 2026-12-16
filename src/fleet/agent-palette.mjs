// The reference preview's stable assignment, shared by every name surface.
export function agentPaletteSlot(id) {
  const key = String(id || '')
  let h = 0
  for (let i = 0; i < key.length; i++) h = ((h << 5) - h + key.charCodeAt(i)) | 0
  return Math.abs(h) % 6
}

export function agentNickClass(id) {
  return 'nick-agent-' + agentPaletteSlot(id)
}

export function agentNickColor(id) {
  return 'var(--agent-ink-' + agentPaletteSlot(id) + ')'
}
