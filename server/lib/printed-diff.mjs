import { Worker } from 'node:worker_threads'

let worker = null
let next = 0
const waiting = new Map()

function start() {
  const started = new Worker(new URL('./printed-diff-worker.mjs', import.meta.url))
  started.unref()
  started.on('message', ({ id, result, error }) => {
    const request = waiting.get(id)
    waiting.delete(id)
    if (!waiting.size) started.unref()
    if (error) request?.reject(new Error(error)); else request?.resolve(result)
  })
  const stopped = error => {
    if (worker !== started) return
    worker = null
    for (const request of waiting.values()) request.reject(error)
    waiting.clear()
  }
  started.on('error', stopped)
  started.on('exit', code => stopped(new Error(`The comparison stopped, code ${code}`)))
  return started
}

/** Compare the printed words of two builds, given each one's page files in order. Off the main thread. */
export function comparePrinted(historical, current) {
  worker ??= start()
  return new Promise((resolve, reject) => {
    const id = ++next
    waiting.set(id, { resolve, reject })
    worker.ref()
    worker.postMessage({ id, historical, current })
  })
}
