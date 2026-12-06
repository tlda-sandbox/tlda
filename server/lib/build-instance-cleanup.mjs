import { rmSync } from 'node:fs'

/** One forked worker owns one private build tree, including while allocating it. */
export function installBuildInstanceCleanup({ worker = process, log = console } = {}) {
  let root = null
  const remove = (reason = 'finished') => {
    if (!root) return
    const owned = root
    const started = Date.now()
    try {
      // A network filesystem can briefly retain an unlinked file while
      // another process closes it. Retry busy/nonempty trees before exit.
      rmSync(owned, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
      root = null
      log.log(`[build-worker] removed private instance ${owned} (${reason}) in ${Date.now() - started}ms`)
    } catch (error) {
      log.error(`[build-worker] failed to remove private instance ${owned} (${reason}): ${error?.message || error}`)
    }
  }
  // The queue cancels the worker's process group. A signal does not unwind
  // async try/finally; without this, cancelled 1GB instances survive forever.
  // Synchronous removal is intentional in this worker, immediately before exit.
  worker.on('SIGTERM', () => { remove('cancelled'); worker.exit(143) })
  worker.on('disconnect', () => { remove('parent disconnected'); worker.exit(0) })
  return { track: allocated => { root = allocated }, remove }
}
