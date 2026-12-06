'use strict'
const { execFile } = require('node:child_process')
const { lstat, readFile, realpath } = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')
const { outsideFolder, referencedImages, referencedPdfs } = require('./submission')

const execute = promisify(execFile)
const branch = 'refs/heads/main'

function draftRemote({ server, assignmentId }) {
  if (!/^[A-Za-z0-9_-]+$/.test(assignmentId)) throw new Error('This homework has an invalid Classroom assignment ID.')
  const url = new URL(`/git/classroom/assignments/${assignmentId}/draft.git`, server)
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Classroom draft sync requires an HTTPS remote.')
  }
  return url.href
}

async function git(cwd, args, env = process.env) {
  const { stdout } = await execute('git', args, { cwd, env, windowsHide: true, timeout: 30_000 })
  return stdout.trimEnd()
}

async function exists(cwd, file) {
  try {
    await git(cwd, ['rev-parse', '--verify', file])
    return true
  } catch (error) {
    if (error.code === 128) return false
    throw error
  }
}

async function attachedFiles(root, source) {
  const targets = [...referencedImages(source), ...referencedPdfs(source)]
  const files = []
  for (const target of new Set(targets)) {
    if (outsideFolder(target)) throw new Error(`An attachment is outside the homework folder: ${target}`)
    const file = path.resolve(root, target)
    const relative = path.relative(root, file)
    if (!relative || relative.split(path.sep)[0] === '.git') throw new Error(`Invalid homework attachment: ${target}`)
    const stat = await lstat(file).catch(error => {
      if (error.code === 'ENOENT') throw new Error(`The homework attachment is missing: ${target}`)
      throw error
    })
    if (!stat.isFile() || await realpath(file) !== file) {
      throw new Error(`The homework attachment must be a file inside the homework folder: ${target}`)
    }
    files.push(relative)
  }
  return files
}

function remoteEnv(remote, token) {
  if (!token || /[\r\n]/.test(token)) throw new Error('A valid Classroom credential is required for this draft.')
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_TRACE_CURL: '0',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`,
    GIT_CONFIG_VALUE_0: `X-Tlda-Student-Token: ${token}`,
    GIT_CONFIG_KEY_1: 'http.followRedirects',
    GIT_CONFIG_VALUE_1: 'false',
  }
}

async function syncDraft({ file, metadata, classroomToken }) {
  const root = await realpath(path.dirname(file))
  const remote = draftRemote(metadata)
  const env = remoteEnv(remote, classroomToken)
  const configured = await git(root, ['remote', 'get-url', 'tlda-classroom']).catch(() =>
    git(root, ['remote', 'get-url', 'origin']).catch(() => null))
  if (configured !== remote || await realpath(await git(root, ['rev-parse', '--show-toplevel'])) !== root) {
    throw new Error('Open the assignment from its Classroom Git draft to sync it here.')
  }
  if (await git(root, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => null) !== branch) {
    throw new Error('Open the main branch of this homework to sync it.')
  }
  if (await exists(root, 'MERGE_HEAD')) return { conflict: true }
  if (await git(root, ['diff', '--cached', '--name-only'])) {
    throw new Error('The Git index has staged changes. Finish that commit in Source Control, then sync again.')
  }
  const files = [path.basename(file), ...await attachedFiles(root, await readFile(file, 'utf8'))]
  await git(root, ['--literal-pathspecs', 'add', '--', ...files])
  if (await git(root, ['--literal-pathspecs', 'diff', '--cached', '--name-only', '--', ...files])) {
    await git(root, ['--literal-pathspecs', 'commit', '--only', '-m', 'Save Classroom draft', '--', ...files])
  }

  try {
    await git(root, ['fetch', '--no-tags', '--', remote, branch], env)
    try {
      await git(root, ['merge', '--no-edit', 'FETCH_HEAD'])
    } catch (error) {
      if (await exists(root, 'MERGE_HEAD')) return { conflict: true }
      throw error
    }
    await git(root, ['push', '--', remote, `HEAD:${branch}`], env)
  } catch (error) {
    const detail = String(error.stderr || error.message).replaceAll(classroomToken, '[credential]').trim()
    throw new Error(detail || 'Git could not finish syncing this draft.')
  }
  return { conflict: false, revision: await git(root, ['rev-parse', 'HEAD']) }
}

module.exports = { draftRemote, syncDraft }
