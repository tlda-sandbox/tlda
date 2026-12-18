import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'

const paths = output => output.split('\0').filter(Boolean)
const short = revision => revision.slice(0, 12)

export function overleafCheckout({ project, sourceDir, workBranch }) {
  const run = promisify(execFile)
  // Never echo transport stderr, command lines or unvalidated URLs. These may
  // include a credential even when the remote was configured without one.
  async function git(...args) {
    try {
      const { stdout } = await run('git', args, { cwd: sourceDir, encoding: 'utf8', timeout: 120000,
        maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } })
      return stdout.replace(/\n$/, '')
    } catch (error) {
      throw Object.assign(new Error(`${project} Overleaf git ${args[0]} failed (${error.signal || error.code || 'unknown exit'}) at ${new Date().toISOString()}.`), { code: error.code })
    }
  }

  async function destination(name) {
    const url = await git('remote', 'get-url', '--all', name)
    if (!url || /[\r\n]/.test(url) || url !== await git('remote', 'get-url', '--push', '--all', name)) {
      throw new Error(`${project}’s ${name} remote has multiple or different fetch and push destinations.`)
    }
    return url
  }

  async function tip(name) {
    const refs = await git('ls-remote', '--symref', name, 'HEAD', 'refs/heads/*')
    const branches = [...refs.matchAll(/^([0-9a-f]+)\s+refs\/heads\/(.+)$/gm)]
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
    const dirty = paths(await git('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none', '-z'))
    if (dirty.length) throw new Error(`${project} has a dirty checkout (${JSON.stringify(dirty[0])}). No uncommitted changes can be sent.`)
    if (expected && revision !== expected) {
      throw new Error(`${project} changed during preflight. Expected ${expected}, found ${revision}.`)
    }
    return revision
  }

  async function ancestor(a, b) {
    try { await git('merge-base', '--is-ancestor', a, b); return true }
    catch (error) { if (error.code === 1) return false; throw error }
  }

  async function preflight(name) {
    const revision = await clean()
    if (await git('rev-parse', '--show-prefix')) {
      throw new Error(`${project} is bound to a subdirectory. A whole-branch push would also send the rest of the repository.`)
    }
    // Only the preview prints a destination. Keep its URL restriction out of pulls.
    const url = await destination(name)
    if (!isAbsolute(url) && !/^https:\/\/(?:git@)?git\.overleaf\.com\/[a-zA-Z0-9_-]+\/?$/.test(url)) {
      throw new Error(`${project} needs one credential-free Overleaf HTTPS URL or an absolute local Git path.`)
    }
    const displayUrl = isAbsolute(url) ? await realpath(url) : url
    const { branch, remoteCommit } = await tip(name)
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
    await clean(revision)
    return { project, remote: name, destination: displayUrl, branch, remoteCommit,
      sourceBranch: workBranch, revision, scope: 'whole commit and reachable history', files, changedFiles, historyFiles }
  }

  return { pullBranch, preflight }
}
