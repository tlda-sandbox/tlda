function unquoteYamlScalar(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed.at(-1) === '"') {
    return trimmed.slice(1, -1).replace(/\\([\\"])/g, '$1')
  }
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed.at(-1) === "'") {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function classroomSubmissionMetadata(source) {
  const match = String(source).match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/)
  if (!match) return null
  const values = new Map()
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/)
    if (field) values.set(field[1], unquoteYamlScalar(field[2]))
  }
  const serverValue = values.get('tlda-classroom-server')
  const assignmentId = values.get('tlda-classroom-assignment')
  if (!serverValue || !assignmentId) return null
  let server
  try {
    server = new URL(serverValue)
  } catch {
    throw new Error('The assignment server must be a complete http or https URL.')
  }
  if (!['http:', 'https:'].includes(server.protocol) || server.username || server.password) {
    throw new Error('The assignment server must be a complete http or https URL without credentials.')
  }
  return { server: server.origin, assignmentId }
}

class ClassroomUploadError extends Error {
  constructor(message, status, otherClass = null) {
    super(message)
    this.name = 'ClassroomUploadError'
    this.status = status
    this.otherClass = otherClass
  }
}

/** The server's word that a homework belongs to a class this sign-in is not in, or null. */
function otherClassFrom(status, result) {
  return status === 409 && result?.reason === 'other-class' ? result : null
}

/**
 * Whether this homework belongs to another class than the one Positron is
 * signed in to: `{ homeworkCourse, signedInCourse, registerUrl }`, or null when
 * it does not, or when the server did not say. Sends nothing of the homework.
 */
async function homeworkInOtherClass({ server, assignmentId, classroomToken, fetchImpl = globalThis.fetch }) {
  const endpoint = new URL(`/api/classroom/assignments/${encodeURIComponent(assignmentId)}`, server)
  try {
    const response = await fetchImpl(endpoint, { headers: { 'x-tlda-student-token': classroomToken } })
    return otherClassFrom(response.status, await response.json())
  } catch {
    return null // The hand-in itself asks again, and says what went wrong.
  }
}

async function submitSubmissionArchive({ server, assignmentId, classroomToken, archiveBytes, pagePath, fetchImpl = globalThis.fetch }) {
  const endpoint = new URL(`/api/classroom/assignments/${encodeURIComponent(assignmentId)}/mine/upload`, server)
  if (pagePath) endpoint.searchParams.set('pagePath', pagePath)
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/zip',
      'x-tlda-student-token': classroomToken,
    },
    body: archiveBytes,
  })
  let result
  try {
    result = await response.json()
  } catch {
    result = null
  }
  if (!response.ok) {
    const problems = Array.isArray(result?.problems) ? ` ${result.problems.join(' ')}` : ''
    throw new ClassroomUploadError(`${result?.error || `The server refused the submission (${response.status}).`}${problems}`, response.status, otherClassFrom(response.status, result))
  }
  if (!result || typeof result.submittedAt !== 'string' || !result.contentRef) {
    throw new ClassroomUploadError('The server returned no durable submission receipt. No successful hand-in was confirmed.', response.status)
  }
  return result
}

module.exports = { ClassroomUploadError, classroomSubmissionMetadata, homeworkInOtherClass, submitSubmissionArchive }
