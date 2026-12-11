// Validate the filename and location separately: a line belongs to this
// file, and is never part of the filesystem lookup.
export function sourceLineLocation(path, start, end = null) {
  if (typeof path !== 'string' || !path) return null
  const lineNumber = value => (typeof value === 'number' || typeof value === 'string') &&
    /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value))
  if (!lineNumber(start) || (end !== null && (!lineNumber(end) || Number(end) < Number(start)))) return null
  return { path, line: Number(start), endLine: end === null ? null : Number(end) }
}

export function leanSourceLocation(path, start, end = null) {
  return typeof path === 'string' && /\.lean$/i.test(path) ? sourceLineLocation(path, start, end) : null
}

// `path/to/file.ext:N` or `:N-M`, for any file with an extension.
export function parseSourceLineReference(value) {
  const match = /^(.+\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?$/.exec(value || '')
  return match && sourceLineLocation(match[1], match[2], match[3] ?? null)
}

export function parseLeanLineReference(value) {
  const match = /^(.+\.lean):(\d+)(?:-(\d+))?$/i.exec(value || '')
  return match && leanSourceLocation(match[1], match[2], match[3])
}

// Older uploads that actually looked for "File.lean:23" have a specific
// missing-filename receipt. Other upload failures still describe a failure.
export function missingLiteralLeanReference(att) {
  if (att?.type !== 'file' || !att.broken || typeof att.error !== 'string' ||
      !att.error.startsWith(`no file at ${att.path} as seen from this process (cwd `)) return null
  return parseLeanLineReference(att.path)
}
