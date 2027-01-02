'use strict'
const vscode = require('vscode')
const { ClassroomUploadError, whoIsSignedIn } = require('./classroom-upload')
const { explainFailure } = require('./build-homework')
const { connect, savedSignIn } = require('./connect')
const { handIn, askWhetherHandedIn } = require('./hand-in')
const { inRightClass } = require('./right-class')
const { whichHomework } = require('./waiting-hand-in')

const clock = time => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
const sending = new Set()

/**
 * Send work that has been kept, and say for certain what became of it. It is
 * forgotten once the class server has it, or when the student decides against
 * it; until then it stays, and goes in when it can.
 *
 * Submitted again meanwhile, the newer version goes next by itself, and what
 * the student is told is about that one.
 */
async function sendKept(work, waiting) {
  const name = whichHomework(work)
  if (sending.has(name)) return
  sending.add(name)
  try {
    for (let next = work; next;) {
      const sent = next
      const newer = () => {
        const kept = waiting.newest(sent)
        return kept && !kept.archiveBytes.equals(sent.archiveBytes) ? kept : null
      }
      next = await sendOne(sent, waiting, newer) ? newer() : null
    }
  } finally { sending.delete(name) }
}

/** One version, to the end. True when a newer one, if there is one, should go next. */
async function sendOne(work, waiting, newer) {
  const { server, assignmentId } = work
  let again = false
  try {
    for (;;) {
      const classroomToken = await connect({ server, assignmentId, again })
      if (!classroomToken) {
        const choice = await vscode.window.showWarningMessage('Not handed in yet.', {
          modal: true,
          detail: `It’ll go in when you connect to your class. Until then your work is safe in ${work.file}.`,
        }, 'Connect')
        if (choice === 'Connect') continue
        return false
      }
      // Nothing has gone yet, so the newest is the one to send.
      if (newer()) return true
      again = false
      const homework = { server, assignmentId, classroomToken }
      if (assignmentId !== 'unnamed' && !await inRightClass({ ...homework, anyway: 'Submit anyway' })) { waiting.forget(work); return true }
      let result
      try {
        result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Handing in your homework…' },
          progress => handIn({ ...homework, archiveBytes: work.archiveBytes, pagePath: work.pagePath, pressedAt: work.pressedAt, press: work.press,
            onDoubt: () => progress.report({ message: 'No answer yet. Asking the class server whether it arrived.' }) }),
        )
      } catch (error) {
        if (!(error instanceof ClassroomUploadError) || error.status !== 401) throw error
        // The class server doesn't know this sign-in: ask for a new one, and go on.
        again = true
        continue
      }
      while (result.state === 'unknown') {
        const again = await vscode.window.showWarningMessage('It isn’t certain yet whether your homework was handed in.', {
          modal: true,
          detail: `The class server stopped answering. Your work is safe in ${work.file}. Check again in a minute, or submit again later: handing in twice does no harm.`,
        }, 'Check again')
        if (again !== 'Check again') return Boolean(newer())
        const held = await askWhetherHandedIn({ ...homework, sha256: result.sha256, press: result.press })
        if (held) result = { state: 'handed-in', submittedAt: held.submittedAt }
        else if (held === false) result = { ...result, state: 'not-handed-in' }
      }
      if (result.state === 'not-handed-in') {
        if (newer()) return true
        await vscode.window.showErrorMessage('Not handed in.', {
          modal: true,
          detail: result.problem
            ? `The class server had a problem: ${result.problem} Your work is safe in ${work.file}. Submit again in a few minutes.`
            : `The class server couldn’t be reached. Your work is safe in ${work.file}. Check your internet connection, then submit again.`,
        })
        return true
      }
      waiting.forget(work)
      if (newer()) return true
      const as = result.name ? `, as ${result.name}` : ''
      const left = work.notSent?.length ? ` Not sent, because your homework doesn’t show ${work.notSent.length === 1 ? 'it' : 'them'}: ${work.notSent.join(', ')}.` : ''
      void vscode.window.showInformationMessage(`Handed in ${assignmentId === 'unnamed' ? 'your homework' : assignmentId} at ${new Date(result.submittedAt).toLocaleString()}${as}.${left}`)
      return true
    }
  } catch (error) {
    if (newer()) return true
    await vscode.window.showErrorMessage(`Not handed in. ${error instanceof ClassroomUploadError ? error.message : explainFailure(error)}`)
    return true
  }
}

/**
 * Work submitted before this editor was connected, or when the class server was
 * out of reach. It is offered and never just sent: on a shared computer the
 * person signed in now may not be the one who pressed Submit.
 */
async function offerWaiting(waiting) {
  for (const work of waiting.all()) {
    const classroomToken = await savedSignIn(work.server)
    if (!classroomToken || sending.has(whichHomework(work))) continue
    const who = await whoIsSignedIn({ server: work.server, classroomToken })
    if (!who) continue
    const choice = await vscode.window.showWarningMessage(`Hand in the homework you submitted on ${clock(work.pressedAt)}, as ${who}?`, {
      modal: true,
      detail: `It isn’t in yet: ${work.file}.${work.changed ? ` You’ve changed that file since. This hands in what you had on ${clock(work.pressedAt)}.` : ''}`,
    }, 'Hand it in', 'Forget it')
    if (choice === 'Hand it in') await sendKept(work, waiting)
    else if (choice === 'Forget it') waiting.forget(work)
  }
}

module.exports = { sendKept, offerWaiting }
