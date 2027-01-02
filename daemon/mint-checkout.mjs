import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { isDeepStrictEqual, promisify } from 'node:util'
import { credentialFreeGitUrl, gitHttpInvocation } from '../shared/git-http-credentials.mjs'
import { redactProcessError } from '../shared/redact-url-credentials.mjs'
import { readDaemonConfig, readDaemonConfigForCwd } from '../agent-launch/permission-ledger.mjs'
import { hasTexRoot, mathLaneDir } from '../agent-launch/paper-lane.mjs'
import { projectBranchRef, safeRefPart } from './git-project-sync.mjs'
import { validateProjectLinkRestore } from './project-link-restore.mjs'

const exec = promisify(execFile)
async function git(cwd, ...args) {
  const call = gitHttpInvocation(args, {
    cwd, timeout: 90_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  })
  try { return (await exec('git', call.args, call.options)).stdout.trim() }
  catch (error) { throw redactProcessError(error) }
}

async function entry(file) {
  try { return await fs.lstat(file) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

// The destination and launch settings belong to this machine. Neither an
// absolute path from the browser nor a downloaded override can choose them.
export async function checkoutDestination({ project, documentRoots }, daemonConfigFile) {
  const { projectCloneRoot, machineId } = readDaemonConfig(daemonConfigFile)
  if (typeof projectCloneRoot !== 'string' || !projectCloneRoot.trim()) {
    throw new Error('This machine has no projectCloneRoot in daemon.yaml.')
  }
  const root = projectCloneRoot.startsWith('~/') ? path.join(os.homedir(), projectCloneRoot.slice(2)) : projectCloneRoot
  if (!path.isAbsolute(root)) throw new Error('projectCloneRoot in daemon.yaml must be an absolute folder or start with ~/.')
  if (!project || safeRefPart(project) !== project || project.includes('..')) throw new Error('Invalid checkout project name')
  const parent = await fs.realpath(root).catch(error => {
    throw new Error(`Cannot use projectCloneRoot in daemon.yaml. ${error.message}`)
  })
  // Discover enclosing worktrees (including gitfiles) and bare repositories
  // from the resolved parent, before an inner checkout can hide them.
  let enclosing
  try {
    const result = await exec('git', ['rev-parse', '--absolute-git-dir'], {
      cwd: parent, env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_DISCOVERY_ACROSS_FILESYSTEM: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    })
    enclosing = result.stdout.trim()
  } catch (error) {
    if (error.code !== 128 || !error.stderr?.startsWith('fatal: not a git repository')) throw error
  }
  if (enclosing) throw new Error(`Cannot clone ${project} inside the Git repository at ${enclosing}. Nothing was changed.`)
  const sourceDir = path.join(parent, project)
  const existing = await entry(sourceDir)
  if (existing && !existing.isDirectory()) throw new Error(`${sourceDir} already exists and is not a checkout directory.`)
  if (existing && !await entry(path.join(sourceDir, '.git'))) {
    throw new Error(`There’s already a folder called ${project} on ${machineId || 'this machine'}, and it isn’t this project. Nothing was changed.`)
  }
  const config = readDaemonConfigForCwd(existing ? sourceDir : parent, daemonConfigFile)
  if (!config.default) throw new Error('No default permission profile is set in daemon.yaml or above the clone folder.')
  if (!config.agentConfigDir && !hasTexRoot(documentRoots)) {
    throw new Error('No agentConfigDir is set in .tlda-daemon.yaml above the clone folder.')
  }
  return { sourceDir, existing: Boolean(existing), config }
}

async function checkTree(dir, revision) {
  // Check the tree before checking it out, including case-insensitive volumes.
  const files = await git(dir, 'ls-tree', '--name-only', '-z', revision)
  if (files.split('\0').some(name => name.toLowerCase() === '.tlda-daemon.yaml')) {
    throw new Error(`Revision ${revision} contains .tlda-daemon.yaml. A downloaded file cannot set this machine's launch permissions.`)
  }
}

// Node's rename can replace even a directory that appeared after the last
// lookup. Use the kernel's exclusive rename, or leave both paths alone.
async function publishCheckout(staging, destination) {
  const script = `
import ctypes, errno, os, sys
lib = ctypes.CDLL(None, use_errno=True)
source, target = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    result = lib.renamex_np(source, target, 4)  # RENAME_EXCL
elif sys.platform == 'linux' and hasattr(lib, 'renameat2'):
    result = lib.renameat2(-100, source, -100, target, 1)  # AT_FDCWD, RENAME_NOREPLACE
else:
    sys.exit('Exclusive directory rename is unavailable on this system.')
if result:
    code = ctypes.get_errno()
    if code in (errno.EEXIST, errno.ENOTEMPTY):
        sys.exit(errno.EEXIST)
    if code in (errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP):
        sys.exit('This filesystem does not support exclusive directory rename.')
    sys.exit(os.strerror(code))
`
  try {
    await exec('python3', ['-I', '-B', '-S', '-c', script, staging, destination], {
      env: { PATH: process.env.PATH }, cwd: '/',
    })
  } catch (error) {
    if (error.code === os.constants.errno.EEXIST) throw new Error(`${destination} appeared during the clone and was left alone.`)
    throw new Error(`Could not install the checkout at ${destination}. ${error.stderr?.trim() || error.message}`, { cause: error })
  }
}

// A repeat takes the same per-project lock, checks the same HEAD and returns
// the same binding. Never seed, submit, reset or switch a pre-existing tree.
export async function linkMintCheckout(params, { sourceSync, daemonConfigFile, linkSource, checkPermission, checkLaunch }) {
  const { project, revision, documentRoots } = params
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('A full accepted source revision is required')
  return sourceSync.runInteractive([project], async () => {
    const { sourceDir, existing, config } = await checkoutDestination(params, daemonConfigFile)
    await checkPermission(sourceDir)
    const branch = projectBranchRef(project).slice('refs/heads/'.length)
    const remote = sourceSync.projectRemoteUrl(project)
    const expectedUrl = credentialFreeGitUrl(remote)
    const reference = `refs/tlda/project/${project}`
    const fetched = `refs/tlda/fetched/${project}`
    const status = sourceSync.bindingStatus(project, sourceDir)
    if (status.binding && (!status.alreadyLinked || !existing)) throw new Error(`${project} already has a binding at ${status.sourceDir}.`)
    sourceSync.assertCanBindSource(project, sourceDir)
    let staging
    let stagingIdentity
    try {
      if (!existing) {
        staging = await fs.mkdtemp(path.join(path.dirname(sourceDir), '.tlda-clone-'))
        stagingIdentity = await fs.lstat(staging)
        await git(staging, 'init', '-q', '-b', branch)
        await git(staging, 'fetch', '--no-tags', '--', remote, `refs/tlda/source/${project}:${fetched}`)
        const actual = await git(staging, 'rev-parse', fetched)
        if (actual !== revision) throw new Error(`${project} moved from ${revision} to ${actual}. Select the new revision before cloning.`)
        await checkTree(staging, revision)
        await git(staging, 'checkout', '-q', '-B', branch, revision)
        await git(staging, 'update-ref', reference, revision)
        await git(staging, 'remote', 'add', 'tlda', expectedUrl)
        if (hasTexRoot(documentRoots)) {
          // The nearest override replaces its parent. Keep the target's
          // permission choice when a paper needs its own guidance lane.
          const agentConfigDir = mathLaneDir({ accounts: config.accounts })
          if (config.agentConfigDir !== agentConfigDir) {
            const override = JSON.stringify({ default: config.default, agentConfigDir }) + '\n'
            await fs.writeFile(path.join(staging, '.tlda-daemon.yaml'), override, { flag: 'wx', mode: 0o600 })
            await fs.appendFile(path.join(staging, '.git/info/exclude'), '\n/.tlda-daemon.yaml\n')
            if (!isDeepStrictEqual(readDaemonConfigForCwd(staging, daemonConfigFile), { ...config, agentConfigDir })) {
              throw new Error('Setting the math agentConfigDir would hide other settings from the enclosing .tlda-daemon.yaml.')
            }
          }
        }
        await validateProjectLinkRestore({ project, sourceDir: staging, documentRoots })
        await checkLaunch(staging)
        await publishCheckout(staging, sourceDir)
        staging = null
      }
      const checkout = await validateProjectLinkRestore({ project, sourceDir, documentRoots })
      if (checkout.branch !== branch) throw new Error(`${sourceDir} is on ${checkout.branch}, not ${branch}. It was left alone.`)
      const head = await git(sourceDir, 'rev-parse', 'HEAD')
      if (head !== revision) throw new Error(`${sourceDir} holds ${head}, not ${revision}. It was left alone.`)
      if (existing) {
        await checkTree(sourceDir, head)
        const url = await git(sourceDir, 'remote', 'get-url', 'tlda')
        if (url !== expectedUrl) throw new Error(`${sourceDir} belongs to a different tlda remote.`)
        const proposal = await git(sourceDir, 'for-each-ref', '--format=%(objectname)', reference)
        if (proposal && proposal !== revision) throw new Error(`${sourceDir} has its own proposal ${proposal}. It was left alone.`)
        if (await git(sourceDir, 'status', '--porcelain', '--untracked-files=no')) {
          throw new Error(`${sourceDir} has local edits and was left alone.`)
        }
        if (hasTexRoot(documentRoots) && config.agentConfigDir !== mathLaneDir({ accounts: config.accounts })) {
          throw new Error(`${sourceDir} needs the math agentConfigDir for its TeX root. The existing checkout was left alone.`)
        }
      }
      await checkLaunch(sourceDir)
      const binding = await linkSource({ project, sourceDir, documentRoots })
      return { ok: true, project, revision, bindingId: binding.bindingId, reused: existing }
    } catch (error) {
      // Once published, even a clean checkout may contain a stash or other
      // local refs. A retry can reuse it after the normal checks above.
      if (!existing && !staging) {
        throw new Error(`${error.message} The checkout at ${sourceDir} was kept.`, { cause: error })
      }
      if (staging && stagingIdentity) {
        const current = await entry(staging)
        if (current?.dev === stagingIdentity.dev && current.ino === stagingIdentity.ino) {
          await fs.rm(staging, { recursive: true, force: true })
        }
      }
      throw error
    }
  })
}
