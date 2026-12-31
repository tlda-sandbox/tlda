/**
 * Which version of a project each tag in somebody's checkout is of.
 *
 * The daemon lists the tags (daemon/checkout-tags.mjs) and nothing is stored
 * here: they stay the checkout's. A tag is of the build with exactly its text.
 * When several builds have it, as when only a figure changed, it is the one
 * nearest the tagged commit in time. If the server has the tagged commit and
 * its drawings are not the build's, it is of that commit. The drawings are the
 * `.svg` files: a figure's PDF in a build can be a blank one of its size, which
 * holds its place in the text. A tag with no such build can still be on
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

// Memoize the shadow-repo git log walk per repo by (shadowHead, tagsKey) and
// advance incrementally across new first-parent builds so opening Edits or
// fetching checkout-tags takes milliseconds instead of rescanning thousands of
// builds on every request or after every rebuild.
const buildsCache = new Map()

function foldCommits(stdout, tags, state) {
  const { text, differ, best } = state
  for (const commit of stdout.split('\x01').slice(1)) {
    const [headLine, ...fields] = commit.replace(/^([^\0\n]*)[\0\n]+/, '$1\0').split('\0')
    const [hash, at] = headLine.split(' ')
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const path = fields[i + 1], [, , , blob, status] = fields[i].trim().split(' ')
      if (!isText(path)) continue
      const was = text.get(path)
      if (status === 'D') text.delete(path); else text.set(path, blob)
      const now = text.get(path)
      tags.forEach(({ files }, t) => {
        const held = files.get(path), apart = b => (b !== undefined && !(held && b.startsWith(held)) ? 1 : 0)
        differ[t] += apart(now) - apart(was)
      })
    }
    if (text.size) tags.forEach((tag, t) => {
      const away = Math.abs(Number(at) - tag.at)
      if (!differ[t] && (!best[t] || away < best[t].away)) best[t] = { hash, away }
    })
  }
  return state
}

const LOG_ARGS = ['log', '--reverse', '--first-parent', '-m', '-z', '--raw', '--no-abbrev', '--no-renames', '--format=%x01%H %at %P']

/** For each tag, the hash of the build with its text, or null. */
async function buildsWithText(repoDir, tags, run = execFile) {
  let head = null
  try {
    head = (await run('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 5_000 })).stdout.trim()
  } catch { head = null }
  const tagsKey = JSON.stringify(tags.map(t => [t.name, t.commit, t.at]))
  const prev = head ? buildsCache.get(repoDir) : null
  if (prev && prev.head === head && prev.tagsKey === tagsKey) return (await prev.promise).hashes

  const work = (async () => {
    const opts = { cwd: repoDir, encoding: 'utf8', timeout: 60_000, maxBuffer: 256 * 1024 * 1024 }
    if (prev && prev.tagsKey === tagsKey && head) {
      try {
        const base = await prev.promise
        const { stdout } = await run('git', [...LOG_ARGS, `${prev.head}..${head}`], opts)
        const firstCommit = stdout.split('\x01')[1]
        const firstParent = firstCommit?.split(/[\0\n]/, 1)[0]?.split(' ')[2]
        if (firstParent === prev.head) {
          const state = {
            text: new Map(base.text),
            differ: [...base.differ],
            best: base.best.map(b => b ? { ...b } : null),
          }
          foldCommits(stdout, tags, state)
          return { ...state, hashes: state.best.map(found => found?.hash ?? null) }
        }
      } catch { /* fall through to full walk */ }
    }
    const { stdout } = await run('git', LOG_ARGS, opts)
    const state = foldCommits(stdout, tags, {
      text: new Map(),
      differ: tags.map(() => 0),
      best: tags.map(() => null),
    })
    return { ...state, hashes: state.best.map(found => found?.hash ?? null) }
  })()

  if (head) {
    buildsCache.set(repoDir, { head, tagsKey, promise: work })
    work.catch(() => {
      if (buildsCache.get(repoDir)?.promise === work) buildsCache.delete(repoDir)
    })
  }
  return (await work).hashes
}

// Whether a commit's drawings are a build's: neither ever changes.
const sameDrawings = new Map()

/** Both have the file, and it isn't the same one. */
async function drawnApart(gitDir, commit, repoDir, build, run) {
  const key = `${gitDir} ${commit} ${build}`
  if (!sameDrawings.has(key)) {
    const drawings = async (args, version) => new Map((await run('git', [...args, 'ls-tree', '-r', '-z', version], { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout
      .split('\0').filter(line => line.endsWith('.svg')).map(line => { const [about, path] = line.split('\t'); return [path, about.split(' ')[2]] }))
    const answer = Promise.all([drawings(['--git-dir', gitDir], commit), drawings(['-C', repoDir], build)])
      .then(([own, built]) => [...own].some(([path, blob]) => built.has(path) && built.get(path) !== blob))
    sameDrawings.set(key, answer)
    answer.catch(() => sameDrawings.delete(key))
  }
  return sameDrawings.get(key)
}

/** The tagged commits that the server has, each with when it was written. */
async function ownCommits(name, tags, run) {
  const { gitDir } = await (await sourceLifecycleStore(name)).gitRepository(), commits = [...new Set(tags.map(({ commit }) => commit))]
  const { stdout } = await run('git', ['--git-dir', gitDir, 'log', '--no-walk=unsorted', '--ignore-missing', '--format=%H %at', ...commits], { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })
  return { gitDir, written: new Map(stdout.split('\n').filter(Boolean).map(line => line.split(' ')).map(([hash, at]) => [hash, Number(at)])) }
}

// Every commit of a project's accepted source, for as long as its head stays:
// asking git about one tag at a time started a process for each, every time.
const acceptedCache = new Map()

async function acceptedCommits(name, run) {
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const head = await git.head(name)
  if (!head) return new Set()
  const known = acceptedCache.get(git.gitDir)
  if (known?.head === head) return known.commits
  const commits = run('git', ['--git-dir', git.gitDir, 'rev-list', head], { encoding: 'utf8', timeout: 60_000, maxBuffer: 256 * 1024 * 1024 })
    .then(({ stdout }) => new Set(stdout.split('\n')))
  acceptedCache.set(git.gitDir, { head, commits })
  commits.catch(() => { if (acceptedCache.get(git.gitDir)?.commits === commits) acceptedCache.delete(git.gitDir) })
  return commits
}

/** [{ name, named, hash, at, source? }]: `hash` is null for a tag that is of nothing here. */
export async function versionsOfTags(name, listed, run = execFile) {
  if (!listed.length) return []
  const tags = filesOfTags(listed)
  const repoDir = shadowRepoDir(name)
  const builds = existsSync(join(repoDir, '.git')) ? [...await buildsWithText(repoDir, tags, run)] : tags.map(() => null)
  const { gitDir, written } = await ownCommits(name, tags, run)
  const redrawn = new Set()
  await Promise.all([...new Map(tags.map((tag, t) => [`${tag.commit} ${builds[t]}`, [tag.commit, builds[t]]])).values()].map(async ([commit, build]) => {
    if (build && written.has(commit) && await drawnApart(gitDir, commit, repoDir, build, run)) redrawn.add(commit)
  }))
  tags.forEach((tag, t) => { if (redrawn.has(tag.commit)) builds[t] = null; tag.at = written.get(tag.commit) ?? tag.at })
  const accepted = builds.every(Boolean) ? new Set() : new Set([...await acceptedCommits(name, run), ...redrawn])
  return tags.map((tag, t) => {
    const found = { name: tag.name, named: tag.named, at: tag.at * 1000 }
    if (builds[t]) return { ...found, hash: builds[t] }
    return accepted.has(tag.commit) ? { ...found, hash: tag.commit, source: true } : { ...found, hash: null }
  })
}
