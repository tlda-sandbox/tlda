'use strict'
const vscode = require('vscode')
const fs = require('node:fs')
const { classroomSubmissionMetadata } = require('./classroom-upload')
const { connect, forgetSignIn } = require('./connect')
const { inRightClass } = require('./right-class')
const { syncDraft } = require('./sync-draft')

const running = new Set()

/** The Sync button. `activeQmd` saves and names the open homework. */
async function syncHomework(activeQmd) {
  const file = await activeQmd('Your .qmd could not be saved, so nothing was synced.')
  if (!file || running.has(file)) return
  running.add(file)
  try {
    const metadata = classroomSubmissionMetadata(fs.readFileSync(file, 'utf8'))
    if (!metadata) throw new Error('This .qmd does not say which class server and assignment it belongs to. Download the homework again from the class website.')
    const attempt = async () => {
      const classroomToken = await connect(metadata)
      if (!classroomToken) return {}
      return vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Syncing your homework…' },
        async () => await inRightClass({ ...metadata, classroomToken }) ? syncDraft({ file, metadata, classroomToken }) : {},
      )
    }
    const { keptBoth, changedHere } = await attempt().catch(async error => {
      if (error.code !== 'signed-out' && error.status !== 401) throw error
      // The sign-in this editor held has ended. Ask for a new one, once.
      await forgetSignIn(metadata.server)
      return attempt()
    })
    if (!keptBoth) return
    if (keptBoth.length) {
      const answers = keptBoth.map(id => id.replace(/^ans-(?:exr-)?/, '')).join(', ')
      void vscode.window.showWarningMessage(`Synced. You had changed ${keptBoth.length === 1 ? 'an answer' : 'answers'} both here and on the website, so both versions are there: ${answers}. Keep the one you want and delete the other.`)
    } else void vscode.window.showInformationMessage(`Synced. This folder and the website have the same homework.${changedHere ? ' Changes from the website are in your file.' : ''}`)
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error))
  } finally { running.delete(file) }
}

module.exports = { syncHomework }
