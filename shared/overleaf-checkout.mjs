import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { createGitRemotes } from './git-remotes.mjs'

const paths = output => output.split('\0').filter(Boolean)
const short = revision => revision.slice(0, 12)

// The CLI checks the bound checkout before requesting a push. The daemon
// repeats the same check against the pins and also uses it for idle export.
export function overleafCheckout({ item, workBranch, run = promisify(execFile), current = () => true, edits = () => 0 }) {
  const { project, sourceDir } = item
  const remotes = createGitRemotes({ sourceDir, run })

  function checkBinding() {
    if (!current()) throw new Error(`${project} checkout binding changed during export.`)
    if (item.sourceOwner) throw new Error(`${project} is a projection of ${item.sourceOwner}. A whole-branch push would include the owner's other files.`)
  }

  // Never echo transport stderr, command lines or unvalidated URLs. These may
  // include a credential even when the remote was configured without one.
  async function git(...args) {
    try {
      const { stdout } = await run('git', args, { cwd: sourceDir, encoding: 'utf8', timeout: 120000,
        maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } })
      return stdout.replace(/\n$/, '')
    } catch (error) {
      throw Object.assign(new Error(`${project} Overleaf git ${args[0]} failed (${error.signal || error.code || 'unknown exit'}) at ${new Date().toISOString()}.`), { code: error.code })
    }
  }

  async function destination(name, expected) {
    const url = await git('remote', 'get-url', '--all', name)
    if (!url || /[\r\n]/.test(url) || url !== await git('remote', 'get-url', '--push', '--all', name)) {
      throw new Error(`${project}’s ${name} remote has multiple or different fetch and push destinations.`)
    }
    // The only other supported destination is a local repository for rehearsal.
    if (!isAbsolute(url) && !/^https:\/\/(?:git@)?git\.overleaf\.com\/[a-zA-Z0-9_-]+\/?$/.test(url)) {
      throw new Error(`${project} needs one credential-free Overleaf HTTPS URL or an absolute local Git path.`)
    }
    const target = isAbsolute(url) ? await realpath(url) : url
    if (expected && target !== expected) throw new Error(`${project}’s ${name} destination changed. Export refused.`)
    return target
  }

  async function tip(name, expected = {}) {
    checkBinding()
    const url = await destination(name, expected.destination)
    const refs = await git('ls-remote', '--symref', name, 'HEAD', 'refs/heads/*')
    const branches = [...refs.matchAll(/^([0-9a-f]+)\s+refs\/heads\/(.+)$/gm)]
    const head = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(refs)?.[1]
    const branch = head ? branches.find(m => m[2] === head) : branches.length === 1 ? branches[0] : null
    if (!branch) throw new Error(`${project}’s ${name} remote advertised ${branches.length} branches without a usable default branch.`)
    if (expected.branch && expected.branch !== branch[2]) throw new Error(`Overleaf uses ${branch[2]} for ${project}. Refused ${expected.branch}.`)
    return { project, remote: name, destination: url, branch: branch[2], remoteCommit: branch[1] }
  }

  async function checkout() {
    checkBinding()
    const branch = await git('symbolic-ref', '-q', 'HEAD')
    if (branch !== workBranch) throw new Error(`${project} has ${branch} checked out. Only ${workBranch} can be exported.`)
    const revision = await git('rev-parse', '--verify', 'HEAD^{commit}')
    const dirty = paths(await git('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none', '-z'))
    return { revision, dirty }
  }

  async function clean(expected, generation) {
    const { revision, dirty } = await checkout()
    if (dirty.length) throw Object.assign(new Error(`${project} has a dirty checkout (${JSON.stringify(dirty[0])}). No uncommitted changes can be sent.`), { code: 'EDIT' })
    if ((expected && revision !== expected) || generation !== edits()) {
      throw Object.assign(new Error(`${project} changed during export. Expected ${expected || 'a quiet checkout'}, found ${revision}.`), { code: 'EDIT' })
    }
    return revision
  }

  async function ancestor(a, b) {
    try { await git('merge-base', '--is-ancestor', a, b); return true }
    catch (error) { if (error.code === 1) return false; throw error }
  }

  async function preflight(name, expected = {}, listFiles = false) {
    const generation = edits()
    const revision = await clean(expected.revision, generation)
    if (await git('rev-parse', '--show-prefix')) {
      throw new Error(`${project} is bound to a subdirectory. A whole-branch push would also send the rest of the repository.`)
    }
    const target = await tip(name, expected)
    const { branch, remoteCommit } = target
    if (revision !== remoteCommit) {
      // A collaborator's new commit may not yet exist locally. Read only its
      // objects, without moving HEAD, tracking refs, or FETCH_HEAD.
      if (!await remotes.resolveRef(remoteCommit)) {
        await git('fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', '--refmap=', name, `refs/heads/${branch}`)
      }
      if (!await ancestor(remoteCommit, revision)) {
        const why = await ancestor(revision, remoteCommit) ? 'collaborator commits ahead' : 'diverged history'
        throw new Error(`No push. ${name}/${branch} at ${short(remoteCommit)} and ${project} at ${short(revision)} have ${why}. Manual review required before tlda project remote pull ${name} --project ${project}.`)
      }
    }
    if (expected.remoteCommit && remoteCommit !== expected.remoteCommit && remoteCommit !== revision) {
      throw new Error(`${name}/${branch} moved from ${expected.remoteCommit} to ${remoteCommit}. No push.`)
    }
    const result = { ...target, sourceBranch: workBranch, revision, scope: 'whole commit and reachable history' }
    if (listFiles) {
      result.files = paths(await git('ls-tree', '-rz', '--full-tree', '--name-only', revision))
      result.changedFiles = paths(await git('diff', '--no-renames', '--name-only', '-z', remoteCommit, revision))
      result.historyFiles = [...new Set(paths(await git('log', '--format=', '--name-only', '--no-renames', '-z', '-m', `${remoteCommit}..${revision}`)))]
    }
    await clean(revision, generation)
    checkBinding()
    return result
  }

  return { tip, destination, checkout, clean, preflight, checkBinding }
}
