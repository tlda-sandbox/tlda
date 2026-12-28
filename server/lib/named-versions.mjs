/**
 * Names for a project's versions, such as `pre-submission`.
 *
 * A name is an annotated Git tag on a build, in the project's own build history
 * (the shadow repo). Git keeps who named it and when, and there is no second
 * list to agree with it. Annotated is Git's word for a tag meant as a release;
 * a plain one is a private bookmark, and is not a name here.
 */
import { execFile as execFileCb } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { listVersions, shadowRepoDir } from './shadow-repo.mjs'

const execFile = promisify(execFileCb)
const git = async (name, args, options = {}) => (await execFile('git', args, { cwd: shadowRepoDir(name), encoding: 'utf8', timeout: 15_000, maxBuffer: 50 * 1024 * 1024, ...options })).stdout

const refuse = (status, message) => Object.assign(new Error(message), { status })

/** Every named version: [{ name, hash, by, at }]. */
export async function namedVersions(name) {
  if (!existsSync(join(shadowRepoDir(name), '.git'))) return []
  const stdout = await git(name, ['for-each-ref', 'refs/tags', '--format=%(objecttype)%00%(refname:strip=2)%00%(*objectname)%00%(taggername)%00%(taggerdate:unix)'])
  return stdout.split('\n').filter(Boolean).map(line => line.split('\0'))
    .filter(([type, tag, commit]) => type === 'tag' && commit && !tag.startsWith('shadow/'))
    .map(([, tag, hash, by, at]) => ({ name: tag, hash, by, at: Number(at) * 1000 }))
}

/**
 * Every build and every name, small enough to send whole: 40 characters and
 * a time for each build, newest first, in the order the history list has them.
 * `times` holds seconds, each as the difference from the one before it.
 */
export async function versionIndex(name) {
  const [versions, names] = await Promise.all([listVersions(name, { limit: null }), namedVersions(name)])
  let last = 0
  const times = versions.map(({ timestamp }) => { const seconds = timestamp / 1000, step = seconds - last; last = seconds; return step })
  return { hashes: versions.map(version => version.hash).join(''), times, names }
}

/** Names a build. Returns the name as Git keeps it. */
export async function nameVersion(name, { version, label, by }) {
  const tag = String(label ?? '').trim().replace(/\s+/g, '-')
  if (!tag) throw refuse(400, 'A version needs a name')
  if (!/^[0-9a-f]{40}$/i.test(String(version))) throw refuse(400, 'version must be a full build hash')
  if (tag.startsWith('-') || /^shadow(\/|$)/.test(tag) || !await git(name, ['check-ref-format', `refs/tags/${tag}`]).then(() => true, () => false)) {
    throw refuse(400, `“${tag}” can't be a version name: Git doesn't allow it`)
  }
  if (!await git(name, ['merge-base', '--is-ancestor', version, 'HEAD']).then(() => true, () => false)) {
    throw refuse(404, `${String(version).slice(0, 7)} is not one of this project's builds, so it can't be named`)
  }
  const who = String(by || 'tlda').replace(/[<>\n]/g, '')
  try {
    await git(name, ['tag', '--annotate', '--no-sign', '-m', String(label).trim(), tag, version], {
      env: { ...process.env, GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: 'tlda@local' },
    })
  } catch (error) {
    const taken = (await namedVersions(name)).find(named => named.name === tag)
    if (taken) throw refuse(409, `“${tag}” already names ${taken.hash.slice(0, 7)}`)
    throw refuse(500, `“${tag}” was not saved: ${error.stderr?.trim() || error.message}`)
  }
  return tag
}

/** Takes a name off its version. The version itself stays. */
export async function unnameVersion(name, tag) {
  if (!(await namedVersions(name)).some(named => named.name === tag)) throw refuse(404, `No version is named “${tag}”`)
  await git(name, ['tag', '--delete', '--', tag])
}
