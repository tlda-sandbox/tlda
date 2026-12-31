'use strict'
const vscode = require('vscode')
const fs = require('node:fs')
const { classroomSubmissionMetadata } = require('./classroom-upload')
const { inRightClass } = require('./right-class')
const { syncDraft } = require('./sync-draft')

const running = new Set()

/** The Sync button. `activeQmd` saves and names the open homework; `secretKey` is where its sign-in is kept. */
async function syncHomework(context, { activeQmd, secretKey }) {
  const file = await activeQmd('Your .qmd could not be saved, so nothing was synced.')
  if (!file || running.has(file)) return
  running.add(file)
  let key
  try {
    const metadata = classroomSubmissionMetadata(fs.readFileSync(file, 'utf8'))
    if (!metadata) throw new Error('This .qmd does not say which class server and assignment it belongs to. Download the homework again from the class website.')
    key = secretKey(metadata.server)
    let classroomToken = await context.secrets.get(key)
    if (!classroomToken) {
      classroomToken = (await vscode.window.showInputBox({
        password: true,
        ignoreFocusOut: true,
        title: 'Homework: Sync',
        prompt: 'Paste the classroom token you received when you registered.',
      }) || '').trim()
      if (!classroomToken) return
      await context.secrets.store(key, classroomToken)
    }
    const { keptBoth, changedHere } = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Syncing your homework…' },
      async () => await inRightClass({ ...metadata, classroomToken }) ? syncDraft({ file, metadata, classroomToken }) : {},
    )
    if (!keptBoth) return
    if (keptBoth.length) {
      const answers = keptBoth.map(id => id.replace(/^ans-(?:exr-)?/, '')).join(', ')
      void vscode.window.showWarningMessage(`Synced. You had changed ${keptBoth.length === 1 ? 'an answer' : 'answers'} both here and on the website, so both versions are there: ${answers}. Keep the one you want and delete the other.`)
    } else void vscode.window.showInformationMessage(`Synced. This folder and the website have the same homework.${changedHere ? ' Changes from the website are in your file.' : ''}`)
  } catch (error) {
    if (error.code === 'signed-out' && key) await context.secrets.delete(key)
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error))
  } finally { running.delete(file) }
}

module.exports = { syncHomework }
