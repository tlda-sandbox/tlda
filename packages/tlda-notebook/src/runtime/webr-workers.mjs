import { WEBR_CDN_BASE_URL } from './webr-helpers.mjs'
import {
  bytesToHex,
  computeWorkerLimit,
  DEFAULT_MAX_WEBR_WORKERS,
  hexToBytes,
  TLDA_WEBR_WORKER_INIT_R,
} from '../core/webr-parallel.mjs'

let cachedWebRClass = null

export async function mountResourcesInWebR(webR, resources) {
  if (!Array.isArray(resources) || !resources.length || !webR?.FS) return
  const rootDir = (await webR.evalRString('getwd()').catch(() => '/home/web_user')) || '/home/web_user'
  for (const [relPath, bytes] of resources) {
    try {
      const parts = relPath.split('/').filter(Boolean)
      let dir = rootDir
      for (const segment of parts.slice(0, -1)) {
        dir = `${dir}/${segment}`
        try { await webR.FS.mkdir(dir) } catch { /* directory may already exist */ }
      }
      await webR.FS.writeFile(`${dir}/${parts.at(-1)}`, bytes)
    } catch {
      // Best-effort resource mount; code that does not need this file still runs.
    }
  }
}

async function loadWebRConstructor(baseUrl) {
  if (!cachedWebRClass) {
    const url = new URL('webr.mjs', baseUrl).href
    const mod = await import(/* @vite-ignore */ url)
    cachedWebRClass = mod.WebR
  }
  return cachedWebRClass
}

/**
 * Pool of background WebR instances (each running in its own browser Web Worker
 * with its own WebAssembly heap and virtual filesystem).
 *
 * Strictly lazy: zero workers are spawned until `ensureStarted()` is invoked by
 * an R chunk using `future`/`furrr`.
 */
export class NotebookWebRWorkerPool {
  constructor({
    baseUrl = WEBR_CDN_BASE_URL,
    isPhone = false,
    maxWorkers = DEFAULT_MAX_WEBR_WORKERS,
    getResources = () => [],
    getPackages = () => ['future', 'furrr'],
    onChange = null,
  } = {}) {
    this.baseUrl = baseUrl
    this.isPhone = isPhone
    this.maxWorkersCap = maxWorkers
    this.getResources = getResources
    this.getPackages = getPackages
    this.onChange = onChange

    this.workers = []
    this.tasks = new Map()
    this.queue = []
    this.nextId = 1
    this.completed = 0
    this.workerStarts = 0
    this.generation = 0
    this.startingPromise = null
    this.mountedResources = new Map()
  }

  limits() {
    return computeWorkerLimit({
      hardwareConcurrency: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 1,
      crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
      hasWorker: typeof Worker === 'function',
      hasSharedArrayBuffer: typeof SharedArrayBuffer === 'function',
      isPhone: this.isPhone,
      maxWorkers: this.maxWorkersCap,
    })
  }

  maxWorkers() {
    return this.limits().max
  }

  /**
   * Ensure `n` ready WebR workers are running. Reuses existing warm workers
   * when already started at the requested count.
   */
  async ensureStarted(requested) {
    const { max, reason } = this.limits()
    if (max < 2) {
      throw new Error(`Browser WebR workers unavailable: ${reason}`)
    }
    const target = Math.max(2, Math.min(Math.floor(Number(requested) || max), max))
    if (this.workers.length === target && this.workers.every(w => w.ready)) {
      return target
    }
    if (this.startingPromise && this.workers.length === target) {
      return this.startingPromise
    }
    this.close()
    const generation = ++this.generation
    const workers = Array.from({ length: target }, (_, index) => ({
      index,
      webR: null,
      task: null,
      ready: false,
      canceledTaskId: null,
    }))
    this.workers = workers
    this.changed('starting')

    const startTask = (async () => {
      try {
        const WebR = await loadWebRConstructor(this.baseUrl)
        const resources = await this.fetchResources()
        const packages = [...new Set(this.getPackages().filter(Boolean))]
        await Promise.all(workers.map(w => this.bootWorker(w, WebR, resources, packages)))
        if (generation !== this.generation) {
          throw new Error('The WebR worker pool was closed while starting.')
        }
        for (const w of workers) w.ready = true
        this.changed('ready')
        this.dispatch()
        return target
      } catch (error) {
        if (generation === this.generation) this.close()
        throw error
      } finally {
        if (this.startingPromise === startTask) this.startingPromise = null
      }
    })()

    this.startingPromise = startTask
    return startTask
  }

  async fetchResources(extraPaths = []) {
    const baseList = await this.getResources() || []
    const list = [...baseList, ...(Array.isArray(extraPaths) ? extraPaths : [])]
    const seen = new Set()
    const entries = []
    for (const resource of list) {
      if (!resource) continue
      if (resource.bytes instanceof Uint8Array) {
        if (seen.has(resource.path)) continue
        seen.add(resource.path)
        entries.push([resource.path, resource.bytes])
        continue
      }
      const relPath = String(resource.path || resource)
      if (!relPath || seen.has(relPath)) continue
      seen.add(relPath)
      if (this.mountedResources.has(relPath)) {
        entries.push([relPath, this.mountedResources.get(relPath)])
        continue
      }
      try {
        const response = await fetch(new URL(resource.url || relPath, location.href), { credentials: 'same-origin' })
        if (!response.ok) continue
        const bytes = new Uint8Array(await response.arrayBuffer())
        this.mountedResources.set(relPath, bytes)
        entries.push([relPath, bytes])
      } catch {
        // Best-effort resource mount.
      }
    }
    return entries
  }

  async bootWorker(w, WebR, resources, packages) {
    this.workerStarts += 1
    w.webR = new WebR({ baseUrl: this.baseUrl })
    await w.webR.init()
    await mountResourcesInWebR(w.webR, resources)
    if (packages.length) {
      await w.webR.installPackages(packages, { quiet: true })
    }
    await w.webR.evalRVoid(`
      Sys.setenv(TLDA_WEBR_WORKER = ${w.index + 1})
      ${TLDA_WEBR_WORKER_INIT_R}
    `)
  }

  submitHex(hex) {
    if (!this.workers.length) throw new Error('No WebR workers are running.')
    const id = this.nextId++
    let resolve
    const done = new Promise(r => { resolve = r })
    this.tasks.set(id, {
      id,
      payload: hexToBytes(hex),
      state: 'queued',
      worker: -1,
      reply: null,
      done,
      resolve,
    })
    this.queue.push(id)
    this.dispatch()
    this.changed('busy')
    return id
  }

  dispatch() {
    for (const w of this.workers) {
      if (!w.ready || w.task !== null) continue
      if (!this.queue.length) break
      const id = this.queue.shift()
      const task = this.tasks.get(id)
      if (!task || task.state !== 'queued') continue
      void this.runTask(w, task)
    }
  }

  async runTask(w, task) {
    w.task = task.id
    w.canceledTaskId = null
    task.state = 'running'
    task.worker = w.index
    this.changed('busy')

    const input = `/tmp/tlda-future-${task.id}.in`
    const output = `/tmp/tlda-future-${task.id}.out`
    let reply
    try {
      await w.webR.FS.writeFile(input, task.payload)
      task.payload = null
      await w.webR.evalRVoid(`.tlda_worker_run(${JSON.stringify(input)}, ${JSON.stringify(output)})`)
      const outBytes = await w.webR.FS.readFile(output)
      try { await w.webR.FS.unlink(output) } catch { /* temp output file may already be removed */ }
      reply = `R:${bytesToHex(outBytes)}`
    } catch (error) {
      try { await w.webR.FS.unlink(input) } catch { /* temp input file may already be unlinked by worker */ }
      try { await w.webR.FS.unlink(output) } catch { /* temp output file may not exist after error */ }
      if (w.canceledTaskId === task.id) {
        reply = 'C:canceled'
      } else if (!this.workers.includes(w)) {
        reply = 'C:worker pool closed'
      } else {
        reply = `E:worker ${w.index + 1} failed: ${error?.message || String(error)}`
      }
    }
    w.task = null
    w.canceledTaskId = null
    this.finishTask(task, reply)
    this.dispatch()
  }

  finishTask(task, reply) {
    if (task.state === 'done') return
    task.state = 'done'
    task.reply = reply
    this.completed++
    task.resolve()
    this.changed()
  }

  state(id) {
    const task = this.tasks.get(id)
    if (!task) return 'done'
    return task.state
  }

  async waitAny(ids) {
    const list = (Array.isArray(ids) ? ids : [ids])
      .map(id => this.tasks.get(id))
      .filter(Boolean)
    if (!list.length) return 0
    return Promise.race(list.map(t => t.done.then(() => t.id)))
  }

  async collect(id) {
    const task = this.tasks.get(id)
    if (!task) return 'E:unknown worker task'
    await task.done
    return task.reply
  }

  release(id) {
    return this.tasks.delete(id)
  }

  cancel(id) {
    const task = this.tasks.get(id)
    if (!task || task.state === 'done') return false
    if (task.state === 'queued') {
      const idx = this.queue.indexOf(id)
      if (idx >= 0) this.queue.splice(idx, 1)
      this.finishTask(task, 'C:canceled')
      return true
    }
    const w = this.workers[task.worker]
    if (w && w.task === id) {
      w.canceledTaskId = id
      try { w.webR?.interrupt?.() } catch { /* worker may have already exited before interrupt */ }
    }
    return true
  }

  cancelAll() {
    for (const id of [...this.tasks.keys()]) this.cancel(id)
  }

  close() {
    this.generation++
    this.startingPromise = null
    const workers = this.workers
    this.workers = []
    this.queue.length = 0
    for (const task of this.tasks.values()) {
      this.finishTask(task, 'C:worker pool closed')
    }
    this.tasks.clear()
    for (const w of workers) {
      try { w.webR?.close?.() } catch { /* worker may already be closed during teardown */ }
    }
    if (workers.length) this.changed('closed')
  }

  info(phase = null) {
    const workers = this.workers.length
    const ready = this.workers.filter(w => w.ready).length
    const busy = this.workers.filter(w => w.task !== null).length
    const queued = this.queue.length
    return {
      phase: phase || (workers === 0 ? 'idle' : ready < workers ? 'starting' : busy > 0 ? 'busy' : 'ready'),
      workers,
      ready,
      busy,
      queued,
      completed: this.completed,
      workerStarts: this.workerStarts,
      maxWorkers: this.maxWorkers(),
    }
  }

  changed(phase = null) {
    this.onChange?.(this.info(phase))
  }
}

export const ClassroomWebRWorkerPool = NotebookWebRWorkerPool
