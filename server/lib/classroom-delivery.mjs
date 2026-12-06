import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, statfs } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { UTILITY_BUILD_OS_PRIORITY } from './build-priority.mjs'

const worker = fileURLToPath(new URL('./classroom-delivery-worker.mjs', import.meta.url))
const running = new Map()
const deliveryStates = new Map()
const MAX_STATE_ENTRIES = 200
let pending = Promise.resolve()

// Post-build classroom delivery skips when free space on the delivery cache
// volume is below 15 GiB, keeping headroom for live edits and builds.
export const DEFAULT_MIN_FREE_BYTES = 15 * 1024 ** 3

export const isHomeworkMaster = root => /^homework\/[^/]+\.qmd$/i.test(root) && !/\.(?:handout|solutions)\.qmd$/i.test(root)
export const classroomDeliveryCache = publicationDir => `${publicationDir}.delivery-cache/handouts`

function recordDeliveryState(key, entry) {
  deliveryStates.delete(key)
  deliveryStates.set(key, entry)
  if (deliveryStates.size > MAX_STATE_ENTRIES) {
    const oldest = deliveryStates.keys().next().value
    if (oldest !== undefined) deliveryStates.delete(oldest)
  }
}

export function classroomDeliveryStatus(request) {
  const key = classroomDeliveryPath(request)
  return deliveryStates.get(key) || null
}

export function resetClassroomDeliveryStatusForTests() {
  deliveryStates.clear()
}

export async function availableFreeBytes(targetPath, measure = statfs) {
  let dir = resolve(targetPath)
  while (!existsSync(dir)) {
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const s = await measure(dir)
  const bytes = s.bavail * s.bsize
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`statfs returned invalid free bytes (${bytes}) for ${dir}`)
  }
  return bytes
}

export function classroomDeliveryPath({ cacheRoot, project, root, sourceRevision, referencedSources = [] }) {
  if (!cacheRoot || !/^[a-z0-9][a-z0-9._:-]*$/i.test(project || '') || !isHomeworkMaster(root || '') || !/^[a-f0-9]{40}$/.test(sourceRevision || '')) throw new Error('Classroom delivery requires a cache, homework root and exact recorded source revision')
  const key = referencedSources.length
    ? sourceRevision + '-' + createHash('sha256').update(JSON.stringify(referencedSources.map(({ project, path, sourceRevision }) =>
      [project, path, sourceRevision]).sort())).digest('hex')
    : sourceRevision
  return join(cacheRoot, encodeURIComponent(project), encodeURIComponent(root), key)
}

export async function readClassroomDelivery(request) {
  const directory = classroomDeliveryPath(request)
  let receipt
  try { receipt = JSON.parse(await readFile(join(directory, 'checked.json'), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (receipt.project !== request.project || receipt.sourceRevision !== request.sourceRevision || receipt.root !== request.root) {
    throw new Error(`Classroom delivery receipt differs from ${request.project} at ${request.sourceRevision}`)
  }
  return { ...receipt, output: join(directory, 'output') }
}

async function runClassroomDelivery(request, readReferencedSource, log) {
  const referencedSources = request.referencedSources || []
  let bookMetadata = []
  if (referencedSources.length) {
    const { bookRenderMetadata } = await import('./book-render-metadata.mjs')
    bookMetadata = await Promise.all(referencedSources.map(async (reference) => {
      const source = await readReferencedSource(reference)
      const { project, path, sourceRevision } = reference
      if (source == null) throw new Error(`Classroom ${request.project}: ${project}/${path} unavailable at recorded revision ${sourceRevision}`)
      return { ...reference, ...bookRenderMetadata(source.toString('utf8'), `${project}/${path} at ${sourceRevision}`) }
    }))
  }
  return new Promise((resolve, reject) => {
    // The utility clamp is the same scheduling class used by ordinary utility
    // builds. Apply it before Node or any Quarto/R descendant starts work.
    const command = process.platform === 'darwin' ? '/usr/sbin/taskpolicy' : 'nice'
    const args = process.platform === 'darwin' ? ['-c', 'utility'] : ['-n', String(UTILITY_BUILD_OS_PRIORITY)]
    const child = spawn(command, [...args, process.execPath, worker], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let tail = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { tail = (tail + bytes.toString()).slice(-16384) })
    child.on('error', reject)
    child.on('close', async (code, signal) => {
      if (code !== 0) { reject(new Error(`Classroom ${request.project} at ${request.sourceRevision}: child exited ${code ?? signal}; ${tail}`)); return }
      try {
        const checked = await readClassroomDelivery(request)
        if (!checked) throw new Error(`Classroom ${request.project}: child exited without checked output; ${tail}`)
        log(`[classroom-delivery] ${request.project}: ${JSON.stringify(checked.timings)}`)
        resolve(checked)
      } catch (error) { reject(error) }
    })
    child.stdin.on('error', reject)
    child.stdin.end(JSON.stringify({ ...request, bookMetadata }))
  })
}

/** Preview starts this and carries its previous checked page; an explicit post awaits it. */
export function startClassroomDelivery({ readReferencedSource, minFreeBytes = 0, measureFreeBytes = null, runWorker = null, ...request }, log = console.log) {
  const key = classroomDeliveryPath(request)
  if (running.has(key)) return running.get(key)
  recordDeliveryState(key, {
    state: 'pending',
    startedAt: new Date().toISOString(),
    project: request.project,
    root: request.root,
    sourceRevision: request.sourceRevision,
  })
  // A cold course must not start a Node process for every homework just to
  // wait at the host lock. Start one child here; the lock also serializes peers.
  const result = pending.then(async () => {
    if (minFreeBytes > 0) {
      let free
      try {
        free = measureFreeBytes ? await measureFreeBytes(request.cacheRoot) : await availableFreeBytes(request.cacheRoot)
      } catch (error) {
        const reason = `could not measure free disk space for ${request.cacheRoot}: ${error?.message || error}`
        recordDeliveryState(key, {
          state: 'skipped',
          reason,
          skippedAt: new Date().toISOString(),
          project: request.project,
          root: request.root,
          sourceRevision: request.sourceRevision,
        })
        log(`[classroom-delivery] skipped ${request.project} at ${request.sourceRevision.slice(0, 9)}: ${reason}`)
        return { skipped: true, reason }
      }
      if (free < minFreeBytes) {
        const gib = bytes => (bytes / 1024 ** 3).toFixed(1)
        const reason = `only ${gib(free)} GiB free on delivery cache volume (requires at least ${gib(minFreeBytes)} GiB free)`
        recordDeliveryState(key, {
          state: 'skipped',
          reason,
          skippedAt: new Date().toISOString(),
          project: request.project,
          root: request.root,
          sourceRevision: request.sourceRevision,
        })
        log(`[classroom-delivery] skipped ${request.project} at ${request.sourceRevision.slice(0, 9)}: ${reason}`)
        return { skipped: true, reason }
      }
    }
    try {
      const checked = await (runWorker || runClassroomDelivery)(request, readReferencedSource, log)
      deliveryStates.delete(key)
      return checked
    } catch (error) {
      recordDeliveryState(key, {
        state: 'failed',
        reason: error?.message || String(error),
        failedAt: new Date().toISOString(),
        project: request.project,
        root: request.root,
        sourceRevision: request.sourceRevision,
      })
      throw error
    }
  }).finally(() => running.delete(key))
  // The caller receives each failure; it must not poison later items' work.
  pending = result.catch(() => {})
  running.set(key, result)
  return result
}
