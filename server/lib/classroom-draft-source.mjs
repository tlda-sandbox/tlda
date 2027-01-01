import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const { mergeHomework } = createRequire(import.meta.url)('../../extensions/tlda-classroom-positron/src/merge-answers.cjs')

const branch = 'refs/heads/main'
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const attachmentPath = /^photos\/[a-z0-9_-]+\.(?:png|jpg|webp|heic|heif|svg|pdf)$/i

function git(repository, args, { env = process.env, input, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--git-dir', repository, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout = []
    const stderr = []
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error)
    })
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve(binary ? Buffer.concat(stdout) : Buffer.concat(stdout).toString('utf8'))
      else reject(new Error(Buffer.concat(stderr).toString('utf8').trim() || `git ${args[0]} exited ${code}`))
    })
    child.stdin.end(input)
  })
}

function checkQmd(file) {
  if (typeof file !== 'string' || !/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.qmd$/.test(file) || file.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('Expected the issued assignment’s QMD filename.')
  }
}

function checkRepoFile(path) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\') || path.includes('\0')
    || path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git')) {
    throw new Error(`Invalid draft repository path: ${path}`)
  }
}

function gitCommitEnv(indexFile) {
  return {
    ...process.env,
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: 'Classroom',
    GIT_AUTHOR_EMAIL: 'classroom@localhost',
    GIT_COMMITTER_NAME: 'Classroom',
    GIT_COMMITTER_EMAIL: 'classroom@localhost',
  }
}

/**
 * Initialize a bare Git repository for one student's assignment draft if it
 * does not already have a `refs/heads/main` commit. Idempotent across races.
 */
export async function initClassroomDraftRepo(repository, files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Initializing a Classroom draft repository requires at least one file.')
  }
  await mkdir(dirname(repository), { recursive: true, mode: 0o700 })
  if (!existsSync(join(repository, 'HEAD'))) {
    await new Promise((resolve, reject) => {
      const child = spawn('git', ['init', '--bare', '--initial-branch=main', repository], { stdio: ['ignore', 'pipe', 'pipe'] })
      const stderr = []
      child.stderr.on('data', chunk => stderr.push(chunk))
      child.on('error', reject)
      child.on('close', code => {
        if (code === 0) resolve()
        else reject(new Error(Buffer.concat(stderr).toString('utf8').trim() || `git init exited ${code}`))
      })
    })
  }
  try {
    const existing = (await git(repository, ['rev-parse', '--verify', branch])).trim()
    if (oid.test(existing)) return { created: false, revision: existing }
  } catch {
    // No initial commit on main yet — seed below.
  }
  const directory = await mkdtemp(join(tmpdir(), 'classroom-draft-init-'))
  const env = gitCommitEnv(join(directory, 'index'))
  try {
    for (const { path, bytes } of files) {
      checkRepoFile(path)
      const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes
      if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) {
        throw new Error(`Expected UTF-8 text or binary bytes for ${path}.`)
      }
      const blob = (await git(repository, ['hash-object', '-w', '--stdin'], { input: Buffer.from(data) })).trim()
      await git(repository, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env })
    }
    const tree = (await git(repository, ['write-tree'], { env })).trim()
    const revision = (await git(repository, ['commit-tree', tree, '-m', 'Initialize Classroom draft from handout'], { env })).trim()
    try {
      await git(repository, ['update-ref', branch, revision, '0'.repeat(revision.length)])
      return { created: true, revision }
    } catch (error) {
      // Another concurrent open may have created the initial commit first.
      const observed = (await git(repository, ['rev-parse', '--verify', branch])).trim()
      if (oid.test(observed)) return { created: false, revision: observed }
      throw error
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function readClassroomDraftSource(repository, file) {
  checkQmd(file)
  const revision = (await git(repository, ['rev-parse', '--verify', branch])).trim()
  const source = await git(repository, ['show', `${revision}:${file}`])
  return { revision, source }
}

/** The homework as it was given to the student, before anything was done on it. */
export async function readHandedOutSource(repository, file) {
  checkQmd(file)
  const handedOut = (await git(repository, ['rev-list', '--max-parents=0', branch])).trim().split('\n').at(-1)
  return (await readClassroomDraftFile(repository, file, handedOut))?.toString('utf8') ?? null
}

/** One of the draft's own files, as it was saved, or null. */
export async function readClassroomDraftFile(repository, path, revision = branch) {
  checkRepoFile(path)
  if (!(await git(repository, ['--literal-pathspecs', 'ls-tree', '--name-only', revision, '--', path])).trim()) return null
  return git(repository, ['show', `${revision}:${path}`], { binary: true })
}

/**
 * The homework as an ordinary ZIP: one folder with the document, its photos, its
 * data and everything it renders with. With `ownOnly`, the document and what the
 * student added or changed, without the files everybody was handed.
 */
export async function zipClassroomDraft(repository, folder, { revision = branch, ownOnly = null } = {}) {
  if (!/^[A-Za-z0-9._-]+$/.test(folder)) throw new Error('Expected a plain folder name for the homework ZIP.')
  let paths = []
  if (ownOnly) {
    const handedOut = (await git(repository, ['rev-list', '--max-parents=0', revision])).trim().split('\n').at(-1)
    const changed = await git(repository, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AM', handedOut, revision])
    paths = ['--', ...new Set([ownOnly, ...changed.split('\0').filter(Boolean)])]
  }
  return git(repository, ['--literal-pathspecs', 'archive', '--format=zip', `--prefix=${folder}/`, revision, ...paths], { binary: true })
}

export async function classroomDraftRevision(repository) {
  return (await git(repository, ['rev-parse', '--verify', branch])).trim()
}

export async function listClassroomDraftFiles(repository, revision = branch) {
  const output = await git(repository, ['ls-tree', '-r', '--name-only', revision])
  return output.trim() ? output.trim().split('\n') : []
}

async function isAncestor(repository, revision, of) {
  try {
    await git(repository, ['merge-base', '--is-ancestor', revision, of])
    return true
  } catch { return false }
}

/** `parents[0]`'s files with these ones written over them, committed. Moves no branch. */
async function commitFiles(repository, { parents, files, remove = [], message }) {
  const directory = await mkdtemp(join(tmpdir(), 'classroom-draft-index-'))
  const env = gitCommitEnv(join(directory, 'index'))
  try {
    await git(repository, ['read-tree', parents[0]], { env })
    for (const { path, bytes } of files) {
      const blob = (await git(repository, ['hash-object', '-w', '--stdin'], { input: bytes })).trim()
      await git(repository, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env })
    }
    // A mode of 0 takes a path out, without the work tree a bare repository lacks.
    if (remove.length) await git(repository, ['update-index', '--index-info'], { env, input: remove.map(path => `0 ${'0'.repeat(40)}\t${path}\n`).join('') })
    const tree = (await git(repository, ['write-tree'], { env })).trim()
    return (await git(repository, ['commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', message], { env })).trim()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function missingAttachments(repository, revision, attachments) {
  if (!attachments.length) return []
  const tracked = new Set((await git(repository, ['ls-tree', '-r', '--name-only', revision, '--', 'photos'])).trim().split('\n').filter(Boolean))
  // A linked file already in Git belongs to that revision, including Positron changes.
  return attachments.filter(attachment => !tracked.has(attachment.path))
}

/**
 * Save a version of the homework that was written starting from `expectedRevision`.
 *
 * When the draft has moved on since, what the student wrote is committed as
 * they wrote it and then merged, so neither version is lost and both stay in
 * the history. The answer then carries the merged `source`, the `base` their
 * own text was committed as (what they go on typing from), and `keptBoth`, the
 * answers that now hold two versions. `conflict` is left for a revision this
 * draft never had. Files in `remove` are ones this version no longer shows,
 * and those in `replace` are written even where the draft has them.
 */
export async function saveClassroomDraftSource(repository, file, { expectedRevision, source, attachments = [], replace = [], remove = [], changeId = null }) {
  checkQmd(file)
  if (typeof expectedRevision !== 'string' || !oid.test(expectedRevision) || typeof source !== 'string') {
    throw new Error('Expected a Git revision and QMD text.')
  }
  for (const attachment of [...attachments, ...replace]) {
    if (!attachmentPath.test(attachment.path) || !Buffer.isBuffer(attachment.bytes)) {
      throw new Error('Expected a supported photo or PDF inside the homework photos folder.')
    }
  }
  const message = `Save Classroom draft${changeId ? `\n\nChange-Id: ${changeId}` : ''}`
  let written = null
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await readClassroomDraftSource(repository, file)
    const missing = [...await missingAttachments(repository, current.revision, attachments), ...replace]
    if (current.source === source && !missing.length) return { conflict: false, revision: current.revision }
    // The save arrived and its answer was lost, so the browser sent it again.
    const received = changeId && (await git(repository, ['log', '-1', '--format=%H', '--fixed-strings', `--grep=Change-Id: ${changeId}`, current.revision])).trim()
    if (received) return { conflict: false, revision: current.revision, source: current.source, base: received, keptBoth: [] }

    let revision, merged = null
    if (current.revision === expectedRevision || current.source === source) {
      revision = await commitFiles(repository, { parents: [current.revision], files: [{ path: file, bytes: source }, ...missing], remove, message })
    } else {
      if (!await isAncestor(repository, expectedRevision, current.revision)) return { conflict: true, revision: current.revision }
      const base = await git(repository, ['show', `${expectedRevision}:${file}`])
      written ||= await commitFiles(repository, {
        parents: [expectedRevision], message,
        files: [{ path: file, bytes: source }, ...await missingAttachments(repository, expectedRevision, attachments)],
      })
      merged = mergeHomework({ base, ours: source, theirs: current.source })
      revision = await commitFiles(repository, {
        parents: [current.revision, written], message: 'Merge Classroom draft',
        files: [{ path: file, bytes: merged.document }, ...missing],
      })
    }
    try {
      await git(repository, ['update-ref', branch, revision, current.revision])
    } catch (error) {
      // Another save landed first. Merge with that one instead.
      if ((await git(repository, ['rev-parse', '--verify', branch])).trim() !== current.revision) continue
      throw error
    }
    return merged
      ? { conflict: false, revision, source: merged.document, base: written, keptBoth: merged.keptBoth }
      : { conflict: false, revision }
  }
  throw new Error('This draft is being saved from too many places at once. Nothing was lost; try again.')
}
