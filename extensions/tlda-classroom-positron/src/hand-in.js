'use strict'
const { createHash, randomUUID } = require('node:crypto')
const { ClassroomUploadError, submitSubmissionArchive, latestHandIns } = require('./classroom-upload')

const NEVER_LEFT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN'])
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Whether these bytes, from this very press, arrived: the receipt, `false` when
 * they did not, or null when the server cannot be asked. The same bytes from an
 * earlier press say nothing about this one, when something else came in between.
 */
async function askWhetherHandedIn({ server, assignmentId, classroomToken, sha256, press, list = latestHandIns }) {
  try {
    const handIns = await list({ server, assignmentId, classroomToken })
    return handIns && (handIns.find(handIn => handIn.sha256 === sha256 && (!handIn.presses || handIn.presses.includes(press))) || false)
  } catch { return null }
}

/**
 * Hand in, and find out for certain whether it arrived. A reply that never came
 * says nothing about the work, so the server is asked, and the same bytes are
 * sent once more when it does not have them; it keeps the first receipt when it
 * is sent the same work twice.
 *
 * Answers `{ state: 'handed-in', submittedAt }`, `{ state: 'not-handed-in', problem }` (`problem` is
 * what the server said was wrong, if it answered at all) or
 * `{ state: 'unknown' }`, and throws only what the server refused.
 */
async function handIn({ archiveBytes, pagePath, pressedAt, press = randomUUID(), send = submitSubmissionArchive, list, pause = wait, onDoubt = () => {}, ...homework }) {
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex')
  let anySent = false, held = null, problem = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await pause(3000)
    try {
      const receipt = await send({ ...homework, archiveBytes, pagePath, pressedAt, press })
      return { state: 'handed-in', submittedAt: receipt.submittedAt, ...(receipt.name ? { name: receipt.name } : {}) }
    } catch (error) {
      if (error instanceof ClassroomUploadError && error.status >= 400 && error.status < 500) throw error
      problem = error instanceof ClassroomUploadError ? error.message : null
      if (!NEVER_LEFT.has(error?.code)) anySent = true
      onDoubt()
      held = await askWhetherHandedIn({ ...homework, sha256, press, list })
      if (held) return { state: 'handed-in', submittedAt: held.submittedAt }
    }
  }
  return { state: held === false || !anySent ? 'not-handed-in' : 'unknown', problem, sha256, press }
}

module.exports = { handIn, askWhetherHandedIn }
