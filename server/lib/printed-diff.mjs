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

function ask(message) {
  worker ??= start()
  return new Promise((resolve, reject) => {
    const id = ++next
    waiting.set(id, { resolve, reject })
    worker.ref()
    worker.postMessage({ id, ...message })
  })
}

/** Compare the printed words of two builds, given each one's page files in order. Off the main thread. */
export function comparePrinted(historical, current) {
  return ask({ historical, current })
}

/**
 * Where passages are printed on the current pages (passage-boxes.mjs), off the
 * main thread. `targets` are `{ texBase, pages: [path, …], lookupPath }`;
 * `slots` are `{ slot_id, file, line, readable, target? }`.
 */
export function locatePrintedPassages(targets, slots) {
  return ask({ passages: { targets, slots } })
}

/**
 * The place in an old build that belongs level with a place in the current one
 * (`levelPlaces` in printed-words.mjs), off the main thread. The pages of each
 * are `{ path, number }`, and need not be all of them.
 */
export function levelPrinted(historical, current, at, reach) {
  return ask({ level: { historical, current, at, reach } })
}
