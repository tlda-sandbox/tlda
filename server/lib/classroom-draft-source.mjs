import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const branch = 'refs/heads/main'
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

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
  if (typeof file !== 'string' || !/^[A-Za-z0-9_-]+\.qmd$/.test(file)) {
    throw new Error('Expected the issued assignment’s QMD filename.')
  }
}

export async function readClassroomDraftSource(repository, file) {
  checkQmd(file)
  const revision = (await git(repository, ['rev-parse', '--verify', branch])).trim()
  const source = await git(repository, ['show', `${revision}:${file}`])
  return { revision, source }
}

export async function saveClassroomDraftSource(repository, file, { expectedRevision, source, attachments = [] }) {
  checkQmd(file)
  if (typeof expectedRevision !== 'string' || !oid.test(expectedRevision) || typeof source !== 'string') {
    throw new Error('Expected a Git revision and QMD text.')
  }
  const current = await readClassroomDraftSource(repository, file)
  if (current.revision !== expectedRevision) return { conflict: true, revision: current.revision }
  for (const attachment of attachments) {
    if (!/^photos\/[a-z0-9_-]+\.(?:png|jpg|webp|heic|heif)$/i.test(attachment.path) || !Buffer.isBuffer(attachment.bytes)) {
      throw new Error('Expected a supported image inside the homework photos folder.')
    }
  }
  const tracked = attachments.length
    ? new Set((await git(repository, ['ls-tree', '-r', '--name-only', expectedRevision, '--', 'photos'])).trim().split('\n'))
    : new Set()
  // A linked file already in Git belongs to that revision, including Positron changes.
  const missing = attachments.filter(attachment => !tracked.has(attachment.path))
  if (current.source === source && !missing.length) return { conflict: false, revision: current.revision }
  const directory = await mkdtemp(join(tmpdir(), 'classroom-draft-index-'))
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(directory, 'index'),
    GIT_AUTHOR_NAME: 'Classroom',
    GIT_AUTHOR_EMAIL: 'classroom@localhost',
    GIT_COMMITTER_NAME: 'Classroom',
    GIT_COMMITTER_EMAIL: 'classroom@localhost',
  }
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
