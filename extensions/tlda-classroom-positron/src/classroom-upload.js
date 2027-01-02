const http = require('node:http')
const https = require('node:https')

// How long the connection may be silent. Not how long a hand-in may take: photos
// over a slow connection keep moving, and only one that has stopped is given up.
const SILENCE_MS = 45_000

/** `fetch`, as far as this file needs it, that gives up on a connection that has gone silent. */
function request(url, { method = 'GET', headers = {}, body, silence = SILENCE_MS } = {}) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? null : Buffer.from(body)
    const sent = (url.protocol === 'https:' ? https : http).request(url, {
      method, headers: { ...headers, ...(bytes ? { 'content-length': bytes.length } : {}) },
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300,
        json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    sent.on('error', reject)
    sent.setTimeout(silence, () => sent.destroy(Object.assign(new Error('The class server stopped answering.'), { code: 'ETIMEDOUT' })))
    sent.end(bytes)
  })
}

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

/**
 * What a homework says about itself, as far as it can be read: a broken header
 * gives null for what it lost, never an error. A handout's two lines are looked
 * for anywhere near the top, for a header whose fences were damaged.
 */
function homeworkHeader(source) {
  const top = String(source).split(/\r?\n/).slice(0, 80).join('\n')
  const named = key => {
    const line = top.match(new RegExp(`^[\\s\\uFEFF]*${key}[ \\t]*:[ \\t]*(.+?)[ \\t]*$`, 'm'))?.[1]
    return line ? unquoteYamlScalar(line).trim() || null : null
  }
  let server = null
  try {
    const url = new URL(named('tlda-classroom-server'))
    if (['http:', 'https:'].includes(url.protocol)) server = url.origin
  } catch { /* none, or one that is not an address */ }
  return { server, assignmentId: named('tlda-classroom-assignment') }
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
 * What stands between this homework and this sign-in: that it belongs to
 * another class (`{ homeworkCourse, signedInCourse, registerUrl }`), that the
 * class has no homework by its name (`{ noSuchHomework: true }`), or null for
 * nothing, or when the server did not say. Sends nothing of the homework.
 */
async function homeworkInOtherClass({ server, assignmentId, classroomToken, fetchImpl = request }) {
  const endpoint = new URL(`/api/classroom/assignments/${encodeURIComponent(assignmentId)}`, server)
  try {
    const response = await fetchImpl(endpoint, { headers: { 'x-tlda-student-token': classroomToken }, silence: 10_000 })
    if (response.status === 404) return { noSuchHomework: true }
    return otherClassFrom(response.status, await response.json())
  } catch {
    return null // The hand-in itself asks again, and says what went wrong.
  }
}

async function submitSubmissionArchive({ server, assignmentId, classroomToken, archiveBytes, pagePath, pressedAt, press, silence, fetchImpl = request }) {
  const endpoint = new URL(`/api/classroom/assignments/${encodeURIComponent(assignmentId)}/mine/upload`, server)
  if (pagePath) endpoint.searchParams.set('pagePath', pagePath)
  // Which press this is, so that sending it again is not handing in again.
  if (press) endpoint.searchParams.set('press', press)
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/zip',
      'x-tlda-student-token': classroomToken,
      ...(pressedAt ? { 'x-tlda-pressed-at': pressedAt } : {}),
    },
    body: archiveBytes,
    ...(silence ? { silence } : {}),
  })
  let result
  try {
    result = await response.json()
  } catch {
    result = null
  }
  // Only the class server's own words say anything about a sign-in or a hand-in.
  // A refusal from something in front of it, while it restarts or on a hotel's
  // Wi-Fi, is the server being out of reach.
  if (response.status >= 400 && response.status < 500 && !result?.error) throw new Error(`Something other than the class server answered (${response.status}).`)
  if (!response.ok) {
    const problems = Array.isArray(result?.problems) ? ` ${result.problems.join(' ')}` : ''
    throw new ClassroomUploadError(`${result?.error || `The server refused the submission (${response.status}).`}${problems}`, response.status, otherClassFrom(response.status, result))
  }
  if (!result || typeof result.submittedAt !== 'string') {
    throw new ClassroomUploadError('The server returned no durable submission receipt. No successful hand-in was confirmed.', response.status)
  }
  return result
}

/** The name this sign-in belongs to, or null when the server doesn't say. */
async function whoIsSignedIn({ server, classroomToken, fetchImpl = request }) {
  try {
    const response = await fetchImpl(new URL('/api/classroom/me', server), { headers: { 'x-tlda-student-token': classroomToken }, silence: 10_000 })
    const me = response.ok ? await response.json() : null
    return me?.displayName || me?.preferredName || null
  } catch { return null }
}

/** What the server holds of this student's work for a homework, newest first; null when it cannot say. */
async function latestHandIns({ server, assignmentId, classroomToken, fetchImpl = request }) {
  const endpoint = new URL(`/api/classroom/assignments/${encodeURIComponent(assignmentId)}/receipts`, server)
  const response = await fetchImpl(endpoint, { headers: { 'x-tlda-student-token': classroomToken }, silence: 10_000 })
  if (response.status === 404) return []
  const result = response.ok ? await response.json() : null
  return Array.isArray(result?.handIns) ? result.handIns : null
}

module.exports = { ClassroomUploadError, homeworkHeader, whoIsSignedIn, classroomSubmissionMetadata, homeworkInOtherClass, latestHandIns, request, submitSubmissionArchive }
