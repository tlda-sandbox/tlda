import { stripVTControlCharacters } from 'node:util'
import { redactUrlCredentials } from '../shared/redact-url-credentials.mjs'

const LIMIT = 3

export function redactStartupTerminal(output) {
  return redactUrlCredentials(stripVTControlCharacters(output || ''))
    .replace(/\b(Bearer\s+|[\w-]*(?:token|password|secret|api[_-]?key)\s*[=:]\s*)\S+/gi, '$1***')
}

function lastLines(output) {
  return redactStartupTerminal(output)
    .split('\n').map(line => line.trimEnd())
    .filter(line => line && !/^Pane is dead\b/.test(line))
    .slice(-6).join('\n').slice(-1200)
}

// Only a pane actually created for a notification can fail. It can exit
// during kickoff, after the wake returned, or just before the next respawn.
// Login and explicit wake forget both the pane and its previous failures.
export function createNotificationStarts({ readExit, send, stopping, log }) {
  const starts = new Map()
  const paused = id => starts.get(id)?.failures === LIMIT

  async function observe(id, confirmed = false) {
    const start = starts.get(id)
    if (!start?.paneId || stopping()) return
    const output = confirmed && start.failures < LIMIT - 1 ? '' : await readExit(start)
    // Cleanup, the sweep and another wake may all see the same exit. Login
    // or a reset during the read also invalidates the observation.
    if ((!confirmed && output === null) || starts.get(id) !== start || stopping()) return
    const failures = start.failures + 1
    starts.set(id, { failures })
    log(`${id} exited before login (${failures}/${LIMIT})`)
    if (failures === LIMIT) {
      const report = {
        type: 'channel-unreachable', agent_id: id, symptom: 'exited-before-login',
        consecutive: failures, observed_at: new Date().toISOString(),
        sender: start.notice.sender, trace_id: start.notice.trace_id, pane_tail: lastLines(output),
      }
      // Reporting must never prevent cleanup of the failed launch.
      try {
        if (await send(report) === false) log(`${id} wake pause report was not accepted`)
      } catch (error) {
        log(`${id} wake pause report failed: ${error.message}`)
      }
    }
  }

  return {
    paused,
    clear: id => starts.delete(id),
    async begin(id, notice) {
      await observe(id)
      if (paused(id)) throw Object.assign(new Error(`${id} exited before login ${LIMIT} times. Message wakes are paused.`), { permanent: true })
      // A declined launch must not displace the running pane. A login
      // during spawn also wins over the late process-created callback.
      const previous = starts.get(id) || { failures: 0 }
      starts.set(id, previous)
      return ({ tmuxSession, paneId }) => {
        if (starts.get(id) === previous) starts.set(id, { failures: previous.failures, notice, session: tmuxSession, paneId })
      }
    },
    exited(id, notice) {
      if (notice && starts.get(id)?.notice === notice) return observe(id, true)
    },
    async sweep(running) {
      for (const [id, start] of starts) {
        if (start.paneId && !running.has(start.session)) await observe(id)
      }
    },
  }
}
