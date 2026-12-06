import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const branch = 'refs/heads/main'
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const attachmentPath = /^photos\/[a-z0-9_-]+\.(?:png|jpg|webp|heic|heif|svg|pdf)$/i

function git(repository, args, { env = process.env, input } = {}) {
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
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'))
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

export async function listClassroomDraftFiles(repository, revision = branch) {
  const output = await git(repository, ['ls-tree', '-r', '--name-only', revision])
  return output.trim() ? output.trim().split('\n') : []
}

export async function saveClassroomDraftSource(repository, file, { expectedRevision, source, attachments = [] }) {
  checkQmd(file)
  if (typeof expectedRevision !== 'string' || !oid.test(expectedRevision) || typeof source !== 'string') {
    throw new Error('Expected a Git revision and QMD text.')
  }
  const current = await readClassroomDraftSource(repository, file)
  if (current.revision !== expectedRevision) return { conflict: true, revision: current.revision }
  for (const attachment of attachments) {
    if (!attachmentPath.test(attachment.path) || !Buffer.isBuffer(attachment.bytes)) {
      throw new Error('Expected a supported photo or PDF inside the homework photos folder.')
    }
  }
  const tracked = attachments.length
    ? new Set((await git(repository, ['ls-tree', '-r', '--name-only', expectedRevision, '--', 'photos'])).trim().split('\n').filter(Boolean))
    : new Set()
  // A linked file already in Git belongs to that revision, including Positron changes.
  const missing = attachments.filter(attachment => !tracked.has(attachment.path))
  if (current.source === source && !missing.length) return { conflict: false, revision: current.revision }
  const directory = await mkdtemp(join(tmpdir(), 'classroom-draft-index-'))
  const env = gitCommitEnv(join(directory, 'index'))
  try {
    await git(repository, ['read-tree', expectedRevision], { env })
    for (const { path, bytes } of [{ path: file, bytes: source }, ...missing]) {
      const blob = (await git(repository, ['hash-object', '-w', '--stdin'], { input: bytes })).trim()
      await git(repository, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env })
    }
    const tree = (await git(repository, ['write-tree'], { env })).trim()
    const revision = (await git(repository, ['commit-tree', tree, '-p', expectedRevision, '-m', 'Save Classroom draft'], { env })).trim()
    try {
      await git(repository, ['update-ref', branch, revision, expectedRevision])
    } catch (error) {
      const observed = (await git(repository, ['rev-parse', '--verify', branch])).trim()
      if (observed !== expectedRevision) return { conflict: true, revision: observed }
      throw error
    }
    return { conflict: false, revision }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
