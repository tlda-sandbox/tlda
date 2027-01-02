'use strict'
const { execFile } = require('node:child_process')
const fs = require('node:fs')
const { lstat, realpath, rm } = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')
const { mergeHomework, sameWork } = require('./merge-answers.cjs')
const { outsideFolder, referencedImages, referencedPdfs } = require('./submission')

// The student's homework is a Git repository on the class server. Sync makes
// the folder it was downloaded into a checkout of that repository, then
// commits, merges and pushes. Nobody has to know that to use it, and anybody
// who does can use the folder like any other.

const execute = promisify(execFile)
const REMOTE = 'tlda-classroom'
const THEIRS = `refs/remotes/${REMOTE}/main`
const RUN_FILE = /\.(?:csv|tsv|wav|rds|rdata|json|txt|r)$/i

/** Something the student can act on, said in full. */
class SyncError extends Error {
  constructor(message, code = null) { super(message); this.code = code }
}

function draftRemote({ server, assignmentId }) {
  if (!/^[A-Za-z0-9._-]+$/.test(assignmentId) || /^\.+$/.test(assignmentId)) throw new SyncError('This homework has an invalid Classroom assignment name.')
  const url = new URL(`/git/classroom/assignments/${assignmentId}/draft.git`, server)
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new SyncError('This homework names a class server without a secure address, so it was not synced.')
  }
  return url.href
}

function gitIn(root, { remote, token }) {
  if (!token || /[\r\n]/.test(token)) throw new SyncError('Connect to the class first, then sync again.', 'signed-out')
  const settings = {
    // The sign-in goes in the environment: a command line can be read by other programs.
    [`http.${remote}.extraHeader`]: `X-Tlda-Student-Token: ${token}`,
    'http.followRedirects': 'false',
    'credential.helper': '',
    'core.askPass': '',
    'commit.gpgSign': 'false',
    'core.hooksPath': path.join(root, '.git', 'tlda-no-hooks'),
  }
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_TRACE_CURL: '0', LC_ALL: 'C', GIT_CONFIG_COUNT: String(Object.keys(settings).length) }
  for (const name of ['GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name]
  Object.entries(settings).forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key
    env[`GIT_CONFIG_VALUE_${index}`] = value
  })
  const git = async (...args) => (await execute('git', ['-C', root, ...args],
    { env, windowsHide: true, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })).stdout.replace(/\n$/, '')
  git.ok = (...args) => git(...args).then(() => true, error => { if (typeof error.code === 'number') return false; throw error })
  git.identify = async () => {
    // A computer where Git was never set up has no name to commit under.
    if (await git.ok('config', 'user.email')) return
    for (const who of ['AUTHOR', 'COMMITTER']) {
      env[`GIT_${who}_NAME`] = 'Classroom student'
      env[`GIT_${who}_EMAIL`] = 'student@localhost'
    }
  }
  return git
}

/** The document, what it shows, and the data and R files it names. */
async function homeworkFiles(root, name) {
  const source = fs.readFileSync(path.join(root, name), 'utf8')
  const files = [name]
  for (const target of new Set([...referencedImages(source), ...referencedPdfs(source)])) {
    if (outsideFolder(target)) throw new SyncError(`This homework shows a file outside its folder: ${target}. Put a copy in the folder, use that one, and sync again.`)
    const file = path.resolve(root, target)
    const found = await lstat(file).catch(() => null)
    if (!found) throw new SyncError(`This homework shows a file that is not in its folder: ${target}. Put it there, or take it out of the answer, and sync again.`)
    if (!found.isFile() || await realpath(file) !== file) throw new SyncError(`${target} is a link to another file. Put a copy of the file itself in the folder, and sync again.`)
    files.push(path.relative(root, file))
  }
  for (const [, , quoted] of source.matchAll(/(["'])((?:(?!\1)[^\\\n])+)\1/g)) {
    if (!RUN_FILE.test(quoted) || outsideFolder(quoted)) continue
    const found = await lstat(path.resolve(root, quoted)).catch(() => null)
    if (found?.isFile()) files.push(path.relative(root, path.resolve(root, quoted)))
  }
  return [...new Set(files.map(file => file.split(path.sep).join('/')))].filter(file => !file.startsWith('.git/'))
}

/** Make the downloaded folder a checkout of the draft, as it was handed out, leaving every file in it alone. */
async function connectFolder(git, root, name, remote) {
  await git('init', '--quiet')
  try {
    await git('symbolic-ref', 'HEAD', 'refs/heads/main')
    await git('config', 'core.autocrlf', 'false')
    await git('remote', 'add', REMOTE, remote)
    await fetchTheirs(git)
    const handedOut = (await git('rev-list', '--max-parents=0', THEIRS)).split('\n').at(-1)
    if (!await git.ok('cat-file', '-e', `${handedOut}:${name}`)) {
      const expected = (await git('ls-tree', '--name-only', handedOut)).split('\n').filter(file => /\.qmd$/i.test(file))
      throw new SyncError(`This file is called ${name}, but the homework on the class server is ${expected.join(' or ')}. Rename it back and sync again.`)
    }
    await git('update-ref', 'refs/heads/main', handedOut)
    await git('read-tree', 'main')
    const missing = (await git('ls-files', '--deleted', '-z')).split('\0').filter(Boolean)
    if (missing.length) await git('--literal-pathspecs', 'checkout-index', '--', ...missing)
  } catch (error) {
    await rm(path.join(root, '.git'), { recursive: true, force: true })
    throw error
  }
}

const fetchTheirs = git => git('fetch', '--quiet', '--no-tags', REMOTE, `+refs/heads/main:${THEIRS}`)

async function commitHere(git, root, name) {
  const files = await homeworkFiles(root, name)
  await git('--literal-pathspecs', 'add', '--force', '--', ...files)
  if (await git.ok('--literal-pathspecs', 'diff', '--cached', '--quiet', '--', ...files)) return
  await git('--literal-pathspecs', 'commit', '--quiet', '--only', '-m', 'Save from the editor', '--', ...files)
}

async function mergeTheirs(git, root, name) {
  const [ours, theirs, base] = [await git('rev-parse', 'HEAD'), await git('rev-parse', THEIRS), await git('merge-base', 'HEAD', THEIRS)]
  const version = async commit => (await execute('git', ['-C', root, 'show', `${commit}:${name}`], { maxBuffer: 64 * 1024 * 1024, windowsHide: true })).stdout
  const { document, keptBoth } = mergeHomework({ base: await version(base), ours: await version(ours), theirs: await version(theirs) })
  await git.ok('merge', '--quiet', '--no-ff', '--no-commit', THEIRS)
  if (!await git.ok('rev-parse', '--verify', '--quiet', 'MERGE_HEAD')) {
    throw new SyncError('A file in this folder is in the way of one from the class server. Nothing was changed. Move files you added yourself out of the folder, and sync again.')
  }
  fs.writeFileSync(path.join(root, name), document)
  await git('--literal-pathspecs', 'add', '--', name)
  const others = (await git('diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean)
  if (others.length) {
    await git('merge', '--abort')
    throw new SyncError(`${others.join(', ')} changed both here and on the class server. Nothing was changed. Rename the one here, use its new name in your answer, and sync again.`)
  }
  await git('commit', '--quiet', '-m', 'Merge the website and the editor')
  return keptBoth
}

/** What Git said, as something to do about it. */
function explain(error, token) {
  if (error instanceof SyncError) return error
  const said = String(error.stderr || error.message).replaceAll(token || '\0', '[sign-in]').trim()
  if (error.code === 'ENOENT' || /xcode-select|no developer tools/i.test(said)) {
    return new SyncError('Sync needs Git, which is not on this computer. Your work is safe in this folder. Install Git and sync again, or use Zip for submission.', 'no-git')
  }
  if (/\b401\b|Authentication failed|could not read Username/i.test(said)) {
    return new SyncError('The class server did not accept this sign-in. Connect to the class again, then sync. Your work is safe in this folder.', 'signed-out')
  }
  if (error.killed || /Could not resolve host|Failed to connect|Couldn't connect|timed out|Connection (?:was )?re(?:set|fused)|unable to access|early EOF|hung up/i.test(said)) {
    return new SyncError('The class server could not be reached. Your work is safe in this folder. Sync again when you are online.', 'offline')
  }
  return new SyncError(`Sync stopped. Your work is safe in this folder. Git said: ${said.slice(0, 500)}`)
}

/**
 * Bring this folder and the website to the same homework. Answers with
 * `keptBoth`, the answers that now hold two versions, and `changedHere`,
 * whether anything the student wrote came from the website.
 */
async function syncDraft({ file, metadata, classroomToken }) {
  try {
    const root = await realpath(path.dirname(file))
    const name = path.basename(file)
    const remote = draftRemote(metadata)
    const git = gitIn(root, { remote, token: classroomToken })
    await git('--version')
    await git.identify()
    if (!fs.existsSync(path.join(root, '.git'))) await connectFolder(git, root, name, remote)
    if (await git('remote', 'get-url', REMOTE).catch(() => null) !== remote) {
      throw new SyncError('This folder is already a Git repository for something else, so it was left alone. Move the homework to a folder of its own and sync again.')
    }
    if (await git('symbolic-ref', '--quiet', 'HEAD').catch(() => null) !== 'refs/heads/main') {
      throw new SyncError('This folder is on another Git branch. Go back to the branch called main, and sync again.')
    }
    if (await git.ok('rev-parse', '--verify', '--quiet', 'MERGE_HEAD')) {
      throw new SyncError('A Git merge was started in this folder and not finished. Finish or cancel it, and sync again.')
    }
    await commitHere(git, root, name)
    const before = fs.readFileSync(path.join(root, name), 'utf8')
    const keptBoth = new Set()
    for (let attempt = 0; attempt < 5; attempt++) {
      await fetchTheirs(git)
      if (await git.ok('merge-base', '--is-ancestor', 'HEAD', THEIRS)) await git('merge', '--quiet', '--ff-only', THEIRS)
      else if (!await git.ok('merge-base', '--is-ancestor', THEIRS, 'HEAD')) for (const id of await mergeTheirs(git, root, name)) keptBoth.add(id)
      const done = { keptBoth: [...keptBoth], changedHere: !sameWork(before, fs.readFileSync(path.join(root, name), 'utf8')) }
      if (await git('rev-parse', 'HEAD') === await git('rev-parse', THEIRS)) return done
      try {
        await git('push', '--quiet', REMOTE, 'HEAD:refs/heads/main')
        return done
      } catch (error) {
        // The website saved while this was merging. Take that too.
        if (!/rejected|fetch first|non-fast-forward|cannot lock ref|failed to update ref/i.test(String(error.stderr))) throw error
      }
    }
    throw new SyncError('The website kept saving while this was syncing. Your work is safe in this folder. Stop typing there for a moment, and sync again.')
  } catch (error) { throw explain(error, classroomToken) }
}

module.exports = { SyncError, draftRemote, syncDraft }
