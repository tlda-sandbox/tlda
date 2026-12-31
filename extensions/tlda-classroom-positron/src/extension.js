'use strict'
const vscode = require('vscode')
const path = require('path')
const fs = require('fs')
const { zipSync } = require('fflate')
const { problems, pdfWarnings } = require('./submission')
const { attachPdf } = require('./attach-pdf')
const { answerBaseline } = require('./answer-baseline')
const images = require('./images')
const visualModeCss = require('./visual-mode-css')
const { ClassroomUploadError, classroomSubmissionMetadata } = require('./classroom-upload')
const { classroomTokenFromUri } = require('./classroom-token')
const { homeworkFiles } = require('./homework-files')
const { findQuarto, rEnvironment } = require('./find-tools')
const { build, buildAsItIs, explainFailure } = require('./build-homework')
const { handIn, askWhetherHandedIn } = require('./hand-in')
const { inRightClass, offerRightClass } = require('./right-class')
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
    rendered = await watched(`Building ${base} for submission…`, signal => {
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

function classroomTokenSecretKey(server) {
  return `tldaClassroom.studentToken:${server}`
}

async function receiveClassroomToken(context, uri) {
  if (uri.path !== '/classroom-token') return
  const registration = classroomTokenFromUri(uri)
  if (!registration) {
    await vscode.window.showErrorMessage('That classroom registration link is not valid.')
    return
  }
  await context.secrets.store(classroomTokenSecretKey(registration.server), registration.classroomToken)
  await vscode.window.showInformationMessage(`${vscode.env.appName || 'Your editor'} is connected to the class. You can sync and hand in homework from here.`)
}

// Hand in without leaving the editor. The ZIP command stays: it is the way to
// hand in when the network is the thing that is broken, and it is what a
// student who has already been told "upload this" is looking for.
async function submitHomework(context) {
  let metadata = null
  try {
    const file = await activeQmd()
    if (!file) return
    metadata = classroomSubmissionMetadata(fs.readFileSync(file, 'utf8'))
    if (!metadata) {
      await vscode.window.showErrorMessage('This .qmd does not say which classroom server and assignment it belongs to. Download the assignment again from the class book, and use "Zip for submission" if you need to hand in now.')
      return
    }

    const secretKey = classroomTokenSecretKey(metadata.server)
    let classroomToken = await context.secrets.get(secretKey)
    if (!classroomToken) {
      classroomToken = (await vscode.window.showInputBox({
        password: true,
        ignoreFocusOut: true,
        title: 'Homework: Submit',
        prompt: 'Paste the classroom token you received when you registered.',
      }) || '').trim()
      if (!classroomToken) return
      await context.secrets.store(secretKey, classroomToken)
    }
    if (!await inRightClass({ ...metadata, classroomToken })) return

    const prepared = await prepareArchive('Submit anyway', file)
    if (!prepared) return

    const handing = { ...metadata, classroomToken }
    let result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Submitting ${metadata.assignmentId}…` },
      progress => handIn({ ...handing, archiveBytes: prepared.bytes, pagePath: prepared.pagePath,
        onDoubt: () => progress.report({ message: 'No answer yet. Asking the class server whether it arrived.' }) }),
    )
    while (result.state === 'unknown') {
      const again = await vscode.window.showWarningMessage('It isn’t certain yet whether your homework was handed in.', {
        modal: true,
        detail: `The class server stopped answering. Your work is safe in ${prepared.file}. Check again in a minute, or submit again later: handing in twice does no harm.`,
      }, 'Check again')
      if (again !== 'Check again') return
      const held = await askWhetherHandedIn({ ...handing, sha256: result.sha256 })
      if (held) result = { state: 'handed-in', submittedAt: held.submittedAt }
      else if (held === false) result = { state: 'not-handed-in' }
    }
    if (result.state === 'not-handed-in') {
      await vscode.window.showErrorMessage('Not handed in.', {
        modal: true,
        detail: `The class server couldn’t be reached. Your work is safe in ${prepared.file}. Check your internet connection, then submit again.`,
      })
      return
    }
    const left = prepared.notSent.length ? ` Not sent, because your homework doesn’t show ${prepared.notSent.length === 1 ? 'it' : 'them'}: ${prepared.notSent.join(', ')}.` : ''
    await vscode.window.showInformationMessage(`Handed in ${metadata.assignmentId} at ${new Date(result.submittedAt).toLocaleString()}.${left}`)
  } catch (error) {
    // A token that the server refuses is a token worth forgetting, or the
    // student is stuck retrying with the bad one and has no way to clear it.
    if (error instanceof ClassroomUploadError && error.status === 401) {
      if (metadata) await context.secrets.delete(classroomTokenSecretKey(metadata.server))
      await vscode.window.showErrorMessage('That classroom token was not accepted. Run Homework: Submit again and paste the token from registration.')
      return
    }
    if (error instanceof ClassroomUploadError && error.otherClass) return offerRightClass(error.otherClass)
    await vscode.window.showErrorMessage(`Not handed in. ${error instanceof ClassroomUploadError ? error.message : explainFailure(error)}`)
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
  context.subscriptions.push(
    vscode.window.registerUriHandler({ handleUri: uri => receiveClassroomToken(context, uri) }),
    vscode.commands.registerCommand('tldaClassroom.checkSubmission', checkSubmission),
    vscode.commands.registerCommand('tldaClassroom.attachPdf', attachPdf),
    vscode.commands.registerCommand('tldaClassroom.zipForSubmission', zipForSubmission),
    vscode.commands.registerCommand('tldaClassroom.sync', () => syncHomework(context, { activeQmd, secretKey: classroomTokenSecretKey })),
    vscode.commands.registerCommand('tldaClassroom.submit', () => submitHomework(context)),
    vscode.commands.registerCommand('tldaClassroom.returnToClassroom', async () => {
      try {
        const file = await activeQmd()
        if (!file) return
        const metadata = classroomSubmissionMetadata(fs.readFileSync(file, 'utf8'))
        if (!metadata) throw new Error('This homework does not name its Classroom server and assignment.')
        const classroomToken = await context.secrets.get(classroomTokenSecretKey(metadata.server))
        if (!classroomToken) throw new Error('Positron has no existing credential for this Classroom server. Use your existing Classroom recovery link.')
        await returnToClassroom({ ...metadata, classroomToken, open: url => vscode.env.openExternal(vscode.Uri.parse(url)) })
      } catch (error) { await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)) }
    }),
  )
}

module.exports = { activate, deactivate() {}, activeQmd, classroomTokenSecretKey, receiveClassroomToken }
