import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../mcp-server/shared-tools.mjs', import.meta.url))

// Keeps the shared tools process running (mcp-server/shared-tools.mjs). When it
// ends, the agents' relays wait for the next one, so it is started again at
// once, and more slowly only while it keeps ending.
export function createSharedToolsClient({ log, script = SCRIPT, start = spawn, firstDelayMs = 250, maxDelayMs = 30_000, steadyAfterMs = 60_000 }) {
  let child = null
  let timer = null
  let stopped = false
  let delay = firstDelayMs

  const launch = () => {
    timer = null
    const startedAt = Date.now()
    child = start(process.execPath, [script], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', text => { for (const line of text.split('\n')) if (line) log.info(line.replace('[shared-tools] ', '')) })
    let over = false
    const ended = why => {
      if (over) return
      over = true
      child = null
      if (stopped) return
      if (Date.now() - startedAt >= steadyAfterMs) delay = firstDelayMs
      log.warn(`shared tools process ended (${why}) after ${Math.round((Date.now() - startedAt) / 1000)} s; starting it again in ${delay} ms`)
      timer = setTimeout(launch, delay)
      delay = Math.min(delay * 2, maxDelayMs)
    }
    child.on('error', error => ended(error.message))
    child.on('exit', (code, signal) => ended(signal || `exit ${code}`))
  }

  return {
    start: () => { if (!child && !timer && !stopped) launch() },
    stop: () => {
      stopped = true
      clearTimeout(timer)
      child?.kill('SIGTERM')
    },
    pid: () => child?.pid ?? null,
  }
}
