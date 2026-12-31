import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { isOverleafRemote } from './overleaf-approval.mjs'

const paths = output => output.split('\0').filter(Boolean)
const short = revision => revision.slice(0, 12)

function pinnedTransport(url) {
  // Resolve this invocation to the reviewed URL in one rewrite. A configured
  // alias or a second URL rewrite could otherwise send the push elsewhere.
  const address = `tlda-overleaf:${randomUUID()}`
  return { address, config: ['-c', `url.${url}.insteadOf=${address}`, '-c', `url.${url}.pushInsteadOf=${address}`] }
}

export function overleafCheckout({ project, sourceDir, workBranch, run = promisify(execFile) }) {
  // Never echo transport stderr, command lines or unvalidated URLs. These may
  // include a credential even when the remote was configured without one.
  async function runGit(args, env = process.env, config = []) {
    try {
      const { stdout } = await run('git', [...config, ...args], { cwd: sourceDir, encoding: 'utf8', timeout: 120000,
        maxBuffer: 64 * 1024 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } })
      return stdout.replace(/\n$/, '')
    } catch (error) {
      throw Object.assign(new Error(`${project} Overleaf git ${args[0]} failed (${error.signal || error.code || 'unknown exit'}) at ${new Date().toISOString()}.`), { code: error.code })
    }
  }
  const git = (...args) => runGit(args)

  async function destination(name) {
    const url = await git('remote', 'get-url', '--all', '--', name)
    if (!url || /[\r\n]/.test(url) || url !== await git('remote', 'get-url', '--push', '--all', '--', name)) {
      throw new Error(`${project}’s ${name} remote has multiple or different fetch and push destinations.`)
    }
    return url
  }

  async function tip(name, { address = name, config = [] } = {}) {
    const refs = await runGit(['ls-remote', '--symref', '--', address, 'HEAD', 'refs/heads/*'], process.env, config)
    const branches = [...refs.matchAll(/^([0-9a-f]{40}|[0-9a-f]{64})\s+refs\/heads\/(.+)$/gm)]
    const head = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(refs)?.[1]
    const branch = head ? branches.find(m => m[2] === head) : branches.length === 1 ? branches[0] : null
    if (!branch) throw new Error(`${project}’s ${name} remote advertised ${branches.length} branches without a usable default branch.`)
    return { branch: branch[2], remoteCommit: branch[1] }
  }

  async function pullBranch(name, expectedBranch) {
    await destination(name)
    const { branch } = await tip(name)
    if (expectedBranch && expectedBranch !== branch) throw new Error(`Overleaf uses ${branch} for ${project}. Refused pull of ${expectedBranch}.`)
    return branch
  }

  async function clean(expected) {
    const branch = await git('symbolic-ref', '-q', 'HEAD')
    if (branch !== workBranch) throw new Error(`${project} has ${branch} checked out. Preflight requires ${workBranch}.`)
    const revision = await git('rev-parse', '--verify', 'HEAD^{commit}')
    // Only commits are sent. A file Git does not track cannot go, so preflight
    // lists it for the reviewer and it does not stop the push.
    const dirty = paths(await git('status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=none', '--no-renames', '-z'))
    if (dirty.length) throw new Error(`${project} has a dirty checkout (${JSON.stringify(dirty[0])}). No uncommitted changes can be sent.`)
    if (expected && revision !== expected) {
      throw new Error(`${project} checkout changed. Expected ${expected}, found ${revision}.`)
    }
    return revision
  }

  async function ancestor(a, b) {
    try { await git('merge-base', '--is-ancestor', a, b); return true }
    catch (error) { if (error.code === 1) return false; throw error }
  }

  async function checkedDestination(name) {
    const url = await destination(name)
    if (!isOverleafRemote(name, url) || (!isAbsolute(url) && !/^https:\/\/(?:git@)?git\.overleaf\.com\/[a-zA-Z0-9_-]+\/?$/.test(url))) {
      throw new Error(`${project} needs one credential-free Overleaf HTTPS URL or a local repository named by the overleaf remote.`)
    }
    return isAbsolute(url) ? realpath(url) : url
  }

  async function preflight(name, expected = {}) {
    const revision = await clean(expected.revision)
    if (await git('rev-parse', '--show-prefix')) {
      throw new Error(`${project} is bound to a subdirectory. A whole-branch push would also send the rest of the repository.`)
    }
    const displayUrl = await checkedDestination(name)
    if (expected.destination && expected.destination !== displayUrl) throw new Error(`${project}’s ${name} destination changed. No push attempted.`)
    const { branch, remoteCommit } = await tip(name, pinnedTransport(displayUrl))
    if (expected.branch && expected.branch !== branch) throw new Error(`Overleaf uses ${branch} for ${project}. Expected ${expected.branch}.`)
    if (expected.remoteCommit && expected.remoteCommit !== remoteCommit) {
      throw new Error(`${name}/${branch} moved from ${expected.remoteCommit} to ${remoteCommit}. No push attempted.`)
    }
    if (revision !== remoteCommit) {
      // Leave even the local object store untouched. An unknown tip cannot
      // be classified as ahead or divergent without fetching its history.
      try { await git('cat-file', '-e', `${remoteCommit}^{commit}`) }
      catch (error) {
        if (error.code !== 128 && error.code !== 1) throw error
        throw new Error(`${name}/${branch} at ${short(remoteCommit)} is missing locally. Preflight fetched no objects. Review incoming history before tlda project remote pull ${name} --project ${project}.`)
      }
      if (!await ancestor(remoteCommit, revision)) {
        const why = await ancestor(revision, remoteCommit) ? 'collaborator commits ahead' : 'diverged history'
        throw new Error(`No push. ${name}/${branch} at ${short(remoteCommit)} and ${project} at ${short(revision)} have ${why}. Manual review required before tlda project remote pull ${name} --project ${project}.`)
      }
    }
    const files = paths(await git('ls-tree', '-rz', '--full-tree', '--name-only', revision))
    const changedFiles = paths(await git('diff', '--no-renames', '--name-only', '-z', remoteCommit, revision))
    const historyFiles = [...new Set(paths(await git('log', '--format=', '--name-only', '--no-renames', '-z', '-m', `${remoteCommit}..${revision}`)))]
    const untrackedFiles = paths(await git('ls-files', '--others', '--exclude-standard', '--directory', '-z'))
    await clean(revision)
    return { project, remote: name, destination: displayUrl, branch, remoteCommit,
      sourceBranch: workBranch, revision, scope: 'whole commit and reachable history', files, changedFiles, historyFiles, untrackedFiles }
  }

  async function push(name, expected, approval, checkBinding) {
    checkBinding()
    const plan = await preflight(name, expected)
    const { destination: reviewedUrl, branch, remoteCommit, revision } = plan
    await clean(revision)
    if (reviewedUrl !== await checkedDestination(name)) throw new Error(`${project}’s ${name} destination changed. No push attempted.`)
    checkBinding()

    const ref = `refs/heads/${branch}`
    const target = pinnedTransport(reviewedUrl)
    if (revision !== remoteCommit) {
      // The ancestry check above permits only a fast-forward. The exact lease
      // checks the old ref as part of updating it, including a concurrent rewind.
      try {
        await runGit(['push', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no',
          `--force-with-lease=${ref}:${remoteCommit}`, '--', target.address, `${revision}:${ref}`], {
          ...process.env, TLDA_REMOTE_PUSH: '1', TLDA_PUSH_APPROVAL_ID: approval, OVERLEAF_PUSH_APPROVED: '',
        }, target.config)
      } catch (error) {
        throw new Error(`${error.message} Expected ${name}/${branch} at ${remoteCommit}. Push result unconfirmed.`)
      }
    }
    const after = await tip(name, target)
    if (after.branch !== branch || after.remoteCommit !== revision) {
      throw new Error(`Expected ${name}/${branch} at ${revision}. Read back ${name}/${after.branch} at ${after.remoteCommit}.`)
    }
    return { project, remote: name, destination: reviewedUrl, branch, commit: revision, verifiedRemoteCommit: after.remoteCommit,
      previousRemoteCommit: remoteCommit, sourceBranch: workBranch, approval }
  }

  return { pullBranch, preflight, push }
}
