'use strict'
const vscode = require('vscode')
const { randomUUID } = require('crypto')
const path = require('path')
const fs = require('fs')
const { zipSync } = require('fflate')
const { problems, pdfWarnings } = require('./submission')
const { attachPdf } = require('./attach-pdf')
const { answerBaseline } = require('./answer-baseline')
const images = require('./images')
const visualModeCss = require('./visual-mode-css')
const { classroomSubmissionMetadata, homeworkHeader } = require('./classroom-upload')
const { installConnect, lastServer, savedSignIn } = require('./connect')
const { homeworkFiles } = require('./homework-files')
const { findQuarto, rEnvironment } = require('./find-tools')
const { build, buildAsItIs, explainFailure } = require('./build-homework')
const { offerWaiting, sendKept } = require('./submit-command')
const { waitingHandIns, whichHomework } = require('./waiting-hand-in')
const { returnToClassroom } = require('./return-to-classroom')
const { syncHomework } = require('./sync-command')

// Positron has no zip command of its own — the only one in the whole app is a
// Copilot chat-log export. So "zip the folder" is Finder or Explorer, which is
// where submissions actually break: folder-select prefixes every entry, macOS
// adds __MACOSX AppleDouble files that a naive "find the .qmd" matches as a
// second candidate, and a previewed document ships its whole _files directory.
//
// Building the archive here instead of describing how to build it removes all
// of that at once, because we choose what goes in.

// Saving first is not a convenience. Both commands read the document back off
// disk, so an unsaved edit is silently absent from what the student hands in —
// they see their answer on screen and submit the version without it.
async function activeQmd(saveFailed = 'Your .qmd could not be saved, so nothing was handed in.') {
  const editor = vscode.window.activeTextEditor
  const activeTabUri = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input?.uri
  const document = editor?.document
    || (activeTabUri && activeTabUri.fsPath.toLowerCase().endsWith('.qmd')
      ? await vscode.workspace.openTextDocument(activeTabUri)
      : null)
  const file = document?.fileName
  if (!file || !file.toLowerCase().endsWith('.qmd')) {
    vscode.window.showErrorMessage('Open your homework .qmd first, then run this.')
    return null
  }
  if (document.isDirty && !(await document.save())) {
    vscode.window.showErrorMessage(saveFailed)
    return null
  }
  return file
}

async function checkSubmission() {
  const file = await activeQmd()
  if (!file) return
  const dir = path.dirname(file)
  const source = fs.readFileSync(file, 'utf8')
  const found = problems(source, image => fs.existsSync(path.join(dir, image)), answerBaseline(file, source))
  const folderPdfs = fs.readdirSync(dir).filter(name => /\.pdf$/i.test(name))
  const warned = pdfWarnings(source, pdf => fs.existsSync(path.join(dir, pdf)), folderPdfs)
  if (!found.length && !warned.length) {
    vscode.window.showInformationMessage('This looks ready to hand in.')
    return
  }
  // One at a time, in a modal: a student who is about to submit should have to
  // read the thing that is wrong, not glance at a status bar.
  if (!found.length) {
    vscode.window.showWarningMessage(
      `This can be handed in. ${warned.length} thing${warned.length === 1 ? '' : 's'} to look at first:`,
      { modal: true, detail: warned.join('\n\n') },
    )
    return
  }
  vscode.window.showWarningMessage(
    `${found.length} thing${found.length === 1 ? '' : 's'} to fix before handing in:`,
    { modal: true, detail: found.concat(warned.length ? ['Also worth a look:', ...warned] : []).join('\n\n') },
  )
}

/**
 * The archive both commands hand over, with the student given a chance to stop.
 *
 * `anyway` is the label on the button that proceeds past the checks. It says
 * what will happen next, because the two commands do different things with the
 * result and "OK" would not tell the student which.
 */
async function prepareArchive(anyway, file) {
  if (!file && !(file = await activeQmd())) return null
  const dir = path.dirname(file)
  const base = path.basename(file).replace(/\.qmd$/i, '')
  const source = fs.readFileSync(file, 'utf8')

  const found = problems(source, image => fs.existsSync(path.join(dir, image)), answerBaseline(file, source))
  if (found.length) {
    const go = await vscode.window.showWarningMessage(
      `${found.length} thing${found.length === 1 ? '' : 's'} would stop this being marked.`,
      { modal: true, detail: found.join('\n\n') },
      anyway,
    )
    if (go !== anyway) return null
  }

  const { files, notSent } = homeworkFiles(file)
  const quarto = findQuarto({ configured: vscode.workspace.getConfiguration('quarto').get('path'), appRoot: vscode.env.appRoot })
  const homework = { file, files, quarto, env: rEnvironment() }
  const watched = (title, work) => vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: true },
    (_progress, cancel) => {
      const stop = new AbortController()
      cancel?.onCancellationRequested(() => stop.abort())
      return work(stop.signal)
    },
  )
  let rendered, stopped = false
  try {
    rendered = await watched(`Building ${base} for submission. This can take a couple of minutes…`, signal => {
      signal.addEventListener('abort', () => { stopped = true })
      return build({ ...homework, signal })
    })
  } catch (error) {
    // Work that does not build is still the student's work. They choose, once
    // they know why, and the page they hand in says what happened.
    const why = stopped ? 'The build was stopped before it finished.' : explainFailure(error)
    const go = await vscode.window.showWarningMessage('Your homework didn’t build.', {
      modal: true,
      detail: `${why}\n\nYou can fix this and try again, or go on with it as it is. You and the grader will both see that it didn’t build.`,
    }, anyway)
    if (go !== anyway) return null
    rendered = await watched(`Preparing ${base} as it is…`, signal => buildAsItIs({ ...homework, signal, stopped, why }))
  }
  return { file, dir, base, source, notSent, ...rendered, bytes: Buffer.from(zipSync(rendered.files)) }
}

async function zipForSubmission() {
  let prepared
  try { prepared = await prepareArchive('Zip anyway') }
  catch (error) { await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); return }
  if (!prepared) return
  const { dir, base, files, bytes } = prepared

  const target = path.join(dir, `${base}-submission.zip`)
  fs.writeFileSync(target, bytes)
  const choice = await vscode.window.showInformationMessage(
    `Made ${base}-submission.zip — ${Object.keys(files).length} files. Upload this.`,
    'Show it',
  )
  if (choice === 'Show it') vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target))
}

// Hand in without leaving the editor. The ZIP command stays: it is the way to
// hand in when the network is the thing that is broken, and it is what a
// student who has already been told "upload this" is looking for.
//
// One press at a time for each homework, as far as keeping what it made: a slow build
// from an earlier press must never end up over the work of a later one.
const presses = new Map()
async function submitHomework(context, waiting) {
  try {
    const file = await activeQmd()
    if (!file) return
    const pressedAt = new Date().toISOString()
    const header = homeworkHeader(fs.readFileSync(file, 'utf8'))
    // A header that is broken or missing is ours to sort out, not the student's:
    // the class server takes the work and the instructor says where it belongs.
    const server = header.server || lastServer(context) || vscode.workspace.getConfiguration('tldaClassroom').get('server')
    if (!server) {
      await vscode.window.showErrorMessage('Not handed in. This file doesn’t say which class it belongs to. Download the homework again from the class website, or use "Zip for submission" and send that to your instructor.')
      return
    }
    const assignmentId = header.assignmentId || 'unnamed', homework = whichHomework({ server, assignmentId, file })
    const before = presses.get(homework)
    let kept
    presses.set(homework, new Promise(resolve => { kept = resolve }))
    await before
    let work
    try {
      const prepared = await prepareArchive('Submit anyway', file)
      if (!prepared) return
      work = { server, assignmentId, file, pressedAt, press: randomUUID(), pagePath: prepared.pagePath, notSent: prepared.notSent, archiveBytes: prepared.bytes, source: prepared.source }
      waiting.keep(work)
    } finally { kept() }
    await sendKept(work, waiting)
  } catch (error) {
    await vscode.window.showErrorMessage(`Not handed in. ${explainFailure(error)}`)
  }
}

function activate(context) {
  try {
    visualModeCss.install(vscode.extensions.getExtension('quarto.quarto')?.extensionPath)
  } catch (error) {
    // Once per failure, not once per activation: the stylesheet belongs to the
    // Quarto extension, and when its folder cannot be written the student can do
    // nothing about it. The message names the file and the error, so a new
    // Quarto install, or a different fault, is reported afresh.
    const reported = `tldaClassroom.visualModeCssFailure:${error.message}`
    if (!context.globalState.get(reported)) {
      context.globalState.update(reported, true)
      vscode.window.showWarningMessage(`tlda Classroom could not style homework callouts in visual mode: ${error.message}`)
    }
  }
  // Photos land beside the document, so they travel with the archive.
  images.register(context)
  const waiting = waitingHandIns(path.join(context.globalStorageUri.fsPath, 'waiting'))
  installConnect(context, () => offerWaiting(waiting))
  void offerWaiting(waiting)
  context.subscriptions.push(
    vscode.commands.registerCommand('tldaClassroom.checkSubmission', checkSubmission),
    vscode.commands.registerCommand('tldaClassroom.attachPdf', attachPdf),
    vscode.commands.registerCommand('tldaClassroom.zipForSubmission', zipForSubmission),
    vscode.commands.registerCommand('tldaClassroom.sync', () => syncHomework(activeQmd)),
    vscode.commands.registerCommand('tldaClassroom.submit', () => submitHomework(context, waiting)),
    vscode.commands.registerCommand('tldaClassroom.returnToClassroom', async () => {
      try {
        const file = await activeQmd()
        if (!file) return
        const metadata = classroomSubmissionMetadata(fs.readFileSync(file, 'utf8'))
        if (!metadata) throw new Error('This homework does not name its Classroom server and assignment.')
        const classroomToken = await savedSignIn(metadata.server)
        if (!classroomToken) throw new Error('This editor isn’t connected to the class yet. Submit your homework once to connect it.')
        await returnToClassroom({ ...metadata, classroomToken, open: url => vscode.env.openExternal(vscode.Uri.parse(url)) })
      } catch (error) { await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)) }
    }),
  )
}

module.exports = { activate, deactivate() {}, activeQmd }
