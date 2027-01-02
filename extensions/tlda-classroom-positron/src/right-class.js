'use strict'
const vscode = require('vscode')
const { homeworkInOtherClass } = require('./classroom-upload')

/** Say which class the homework is for, and offer the page that connects to it. */
async function offerRightClass({ homeworkCourse, signedInCourse, registerUrl }, anyway) {
  const connect = `Register for ${homeworkCourse.title}`
  const choice = await vscode.window.showWarningMessage(
    `This homework is for ${homeworkCourse.title}, but you are connected to ${signedInCourse.title}.`,
    { modal: true, detail: `Nothing was sent. Register for ${homeworkCourse.title}, or sign in if you already have, and choose Connect Positron there. Then try again.` },
    ...(registerUrl ? [connect] : []), ...(anyway ? [anyway] : []),
  )
  if (choice === connect) await vscode.env.openExternal(vscode.Uri.parse(registerUrl))
  return Boolean(anyway) && choice === anyway
}

/**
 * Ask before anything of a homework is sent: true when it may be, false when it
 * belongs to another class, or is an old copy, and the student has been told so.
 * With `anyway`, a button of that name lets them go on, and the class server
 * takes the work: neither is ever a reason to turn a hand-in away.
 */
async function inRightClass({ anyway, ...homework }) {
  const other = await homeworkInOtherClass(homework)
  if (other?.noSuchHomework) {
    const choice = await vscode.window.showWarningMessage('This looks like an old copy of the homework.', {
      modal: true,
      detail: 'Your class has no homework with the name inside this file. Nothing was sent, and your file is unchanged. Download the homework again from the class website and copy your answers into it.',
    }, ...(anyway ? [anyway] : []))
    return Boolean(anyway) && choice === anyway
  }
  return other ? offerRightClass(other, anyway) : true
}

module.exports = { inRightClass, offerRightClass }
