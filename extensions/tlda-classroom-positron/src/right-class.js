'use strict'
const vscode = require('vscode')
const { homeworkInOtherClass } = require('./classroom-upload')

/** Say which class the homework is for, and offer the page that connects to it. */
async function offerRightClass({ homeworkCourse, signedInCourse, registerUrl }) {
  const connect = `Register for ${homeworkCourse.title}`
  const choice = await vscode.window.showWarningMessage(
    `This homework is for ${homeworkCourse.title}, but you are connected to ${signedInCourse.title}.`,
    { modal: true, detail: `Nothing was sent. Register for ${homeworkCourse.title}, or sign in if you already have, and choose Connect Positron there. Then try again.` },
    ...(registerUrl ? [connect] : []),
  )
  if (choice === connect) await vscode.env.openExternal(vscode.Uri.parse(registerUrl))
}

/**
 * Ask before anything of a homework is sent: true when it may be, false when it
 * belongs to another class and the student has been told so.
 */
async function inRightClass(homework) {
  const other = await homeworkInOtherClass(homework)
  if (other) await offerRightClass(other)
  return !other
}

module.exports = { inRightClass, offerRightClass }
