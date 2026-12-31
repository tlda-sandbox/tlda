/**
 * Versions a project never was: a Git tag in its checkout with text no build
 * and no accepted revision has, such as a commit an agent put together to
 * compare the paper with. The daemon sends the tag's documents as a commit of
 * their own (daemon/tag-version.mjs), and it is held here by a ref beside the
 * accepted source, so it opens like any old version and is in no history.
 *
 * The ref is under the machine that has the tag, and goes when the tag does.
 */
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { gitDaemonNamespace, historySeedRef } from '../../shared/history-seed-ref.mjs'
import { sourceLifecycleStore } from './project-store.mjs'
import { encodeRefComponent } from './source-git-store.mjs'

const execFile = promisify(execFileCb)
const root = daemon => `refs/tlda/side/${gitDaemonNamespace(daemon)}/`

async function repository(project) {
  const { gitDir } = await (await sourceLifecycleStore(project)).gitRepository()
  return async (...args) => (await execFile('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', timeout: 30_000 })).stdout.trim()
}

/** Keeps the commit a daemon has just sent for a tag. */
export async function keepSideVersion(project, tag, { commit, daemon }) {
  const git = await repository(project)
  await git('update-ref', `${root(daemon)}${encodeRefComponent(tag)}`, `${commit}^{commit}`)
  await git('update-ref', '-d', historySeedRef({ daemonId: daemon, revision: commit }))
}

/** Lets go of the versions whose tags are no longer among those the daemon lists. Answers with the tags that went. */
export async function dropSideVersions(project, { tags, daemon }) {
  // A daemon from before it said who it is.
  if (!daemon) return []
  const git = await repository(project), held = root(daemon)
  const refs = (await git('for-each-ref', '--format=%(refname)', held)).split('\n').filter(Boolean)
  if (!refs.length) return []
  const there = new Set(tags.map(({ name }) => `${held}${encodeRefComponent(name)}`))
  const gone = refs.filter(ref => !there.has(ref))
  for (const ref of gone) await git('update-ref', '-d', ref)
  return gone.map(ref => ref.slice(held.length))
}
