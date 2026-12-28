/**
 * Which version of a project each tag in somebody's checkout is of.
 *
 * The daemon lists the tags (daemon/checkout-tags.mjs) and nothing is stored
 * here: they stay the checkout's. A tag is of the build with exactly its text.
 * When several builds have it, as when only a figure changed, it is the one
 * nearest the tagged commit in time. A tag with no such build can still be on
 * a revision of the accepted source, which history shows too. Otherwise it is
 * of nothing here, and that is what it says: no build is guessed.
 */
import { execFile as execFileCb } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sourceLifecycleStore } from './project-store.mjs'
import { shadowRepoDir } from './shadow-repo.mjs'

const execFile = promisify(execFileCb)
// The build history's own note to agents, in every build and no checkout.
const isText = path => /\.(tex|qmd|md)$/.test(path) && path !== 'CLAUDE.md'

/** Each tag's text files, from what changed between neighbours. */
function filesOfTags(tags) {
  let files = new Map()
  return tags.map(({ changes, ...tag }) => {
    files = new Map(files)
    for (const [path, blob] of Object.entries(changes)) { if (blob) files.set(path, blob); else files.delete(path) }
    return { ...tag, files }
  })
}

/** For each tag, the hash of the build with its text, or null. */
async function buildsWithText(repoDir, tags) {
  const { stdout } = await execFile('git', ['log', '--reverse', '--first-parent', '-m', '-z', '--raw', '--no-abbrev', '--no-renames', '--format=%x01%H %at'], { cwd: repoDir, encoding: 'utf8', timeout: 60_000, maxBuffer: 256 * 1024 * 1024 })
  const text = new Map()
  // How many of the build's files each tag has differently: none is a match.
  const differ = tags.map(() => 0)
  const best = tags.map(() => null)
  for (const commit of stdout.split('\x01').slice(1)) {
    const [head, ...fields] = commit.replace(/^([^\0\n]*)[\0\n]+/, '$1\0').split('\0')
    const [hash, at] = head.split(' ')
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const path = fields[i + 1], [, , , blob, status] = fields[i].trim().split(' ')
      if (!isText(path)) continue
      const was = text.get(path)
      if (status === 'D') text.delete(path); else text.set(path, blob)
      const now = text.get(path)
      tags.forEach(({ files }, t) => {
        const held = files.get(path), apart = blob => (blob !== undefined && !(held && blob.startsWith(held)) ? 1 : 0)
        differ[t] += apart(now) - apart(was)
      })
    }
    if (text.size) tags.forEach((tag, t) => {
      const away = Math.abs(Number(at) - tag.at)
      if (!differ[t] && (!best[t] || away < best[t].away)) best[t] = { hash, away }
    })
  }
  return best.map(found => found?.hash ?? null)
}

/** [{ name, named, hash, at, source? }]: `hash` is null for a tag that is of nothing here. */
export async function versionsOfTags(name, listed) {
  if (!listed.length) return []
  const tags = filesOfTags(listed)
  const repoDir = shadowRepoDir(name)
  const builds = existsSync(join(repoDir, '.git')) ? await buildsWithText(repoDir, tags) : tags.map(() => null)
  let source = null
  const inSource = async commit => {
    source ??= (async () => {
      const git = await (await sourceLifecycleStore(name)).gitRepository()
      return { gitDir: git.gitDir, head: await git.head(name) }
    })()
    const { gitDir, head } = await source
    return head && execFile('git', ['--git-dir', gitDir, 'merge-base', '--is-ancestor', commit, head], { timeout: 10_000 }).then(() => true, () => false)
  }
  return Promise.all(tags.map(async (tag, t) => {
    const found = { name: tag.name, named: tag.named, at: tag.at * 1000 }
    if (builds[t]) return { ...found, hash: builds[t] }
    return await inSource(tag.commit) ? { ...found, hash: tag.commit, source: true } : { ...found, hash: null }
  }))
}
