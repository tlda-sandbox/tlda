// Locally-bound project metadata, one GET per binding.
//
// A project whose GET fails is omitted from the returned list — and that
// omission used to be silent locally: the only trace was a `daemon-warning`
// message sent over the same WebSocket that may be down. Measured 2026-09-29:
// qtm285-book's metadata never loaded across three welcomes and nothing local
// said so. The failure now also logs where the daemon runs.
//
// Bounded, not queued: requests run in chunks of `concurrency` with a
// per-request `timeoutMs`, so a sick server costs at most one timeout per
// chunk instead of an unbounded sequential stall (measured 105s across 155
// bindings on one welcome). Only a confirmed HTTP/2 session retirement
// permits a second GET, inside the same deadline and concurrency slot.
export async function loadLocallyBoundProjects({ boundProjectNames, fetchProject, waitForMetadataRetry, sendWarning, log, onFailure = null, timeoutMs = 10000, concurrency = 10 }) {
  const names = boundProjectNames()
  const loaded = []
  async function readMetadata(name, signal) {
    try {
      return await fetchProject(name, { signal })
    } catch (error) {
      if (!(await waitForMetadataRetry?.(error, signal))) throw error
      return fetchProject(name, { signal })
    }
  }
  const fetchOne = async name => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)
    try {
      return await readMetadata(name, controller.signal)
    } catch (error) {
      const reason = error?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : error.message
      const message = `Linked project metadata is unavailable for ${name}: ${reason}`
      onFailure?.(name, error)
      log.warn(message)
      sendWarning({
        type: 'daemon-warning',
        warning: 'linked-project-metadata-unavailable',
        severity: 'error',
        project: name,
        message,
      })
      return null
    } finally {
      clearTimeout(timer)
    }
  }
  for (let index = 0; index < names.length; index += concurrency) {
    const chunk = await Promise.all(names.slice(index, index + concurrency).map(fetchOne))
    for (const project of chunk) if (project) loaded.push(project)
  }
  return loaded
}

// A read that failed is made again by itself. Nothing else did that: on
// 2027-01-02 ten projects timed out at one welcome and stayed out of the
// daemon's list until an unrelated project's metadata changed. The wait doubles
// up to ten minutes, and a retry warns only locally, since the first failure
// told the server. A project the server says it does not have (404) waits for
// the next welcome, as a new link or a metadata change reads it anyway.
export function createBoundProjectRetry({ load, onLoaded, log, firstMs = 60_000, maxMs = 600_000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let missing = new Set()
  let timer = null
  let waitMs = firstMs
  let generation = 0

  function arm() {
    if (timer) clearTimer(timer)
    timer = null
    if (!missing.size) return
    timer = setTimer(retry, waitMs)
    timer?.unref?.()
  }
  async function retry() {
    timer = null
    const mine = generation
    const names = [...missing]
    const failed = new Map()
    let loaded = []
    try { loaded = await load(names, (name, error) => failed.set(name, error)) }
    catch (error) { log.warn(`retrying linked project metadata failed: ${error.message}`) }
    if (mine !== generation) return // a whole read has replaced this one
    missing = new Set(names.filter(name => !loaded.some(project => project.name === name) && failed.get(name)?.status !== 404))
    waitMs = Math.min(maxMs, waitMs * 2)
    arm()
    if (loaded.length) onLoaded(loaded)
  }
  return {
    // After a whole read: what it could not get, by name and error.
    begin(failures) {
      generation++
      missing = new Set([...failures].filter(([, error]) => error?.status !== 404).map(([name]) => name))
      waitMs = firstMs
      arm()
    },
    missing: () => [...missing],
    stop() { generation++; missing = new Set(); arm() },
  }
}
