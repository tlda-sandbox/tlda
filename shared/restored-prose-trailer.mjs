const prefix = 'Tlda-Restored-Prose: '

export function formatRestoredProseTrailer(citation) {
  return prefix + JSON.stringify(citation)
}

export function parseRestoredProseTrailer(message) {
  const lines = message.split('\n').filter(line => line.startsWith(prefix))
  if (lines.length !== 1 || lines[0].length > 4096) return null
  try { return JSON.parse(lines[0].slice(prefix.length)) } catch { return null }
}
