// Memory-pressure launch throttling and batch launch staggering.
//
// Prevents the Dec 28 lock-up shape (about a dozen agents launching at once
// while host memory pressure is already raised, driving load to 45 on 10 cores):
//
//  1. Before admitting any non-bot agent launch (`wake`, `mint`, `spawn`),
//     probe host memory pressure (`sysctl -n kern.memorystatus_vm_pressure_level`
//     on macOS). While pressure is raised (`level >= raisedLevel`, default 2),
//     hold the launch and report *why* (naming memory pressure and the observed
//     reading). Explicit launches keep their place until pressure drops.
//     Notification wakes supply a zero wait so they can re-queue.
//  2. Space out consecutive non-bot launches by `staggerIntervalMs` so
//     simultaneous multi-agent wakes cannot trigger a launch storm.

import { runProgram as execFileP } from '../shared/run-program.mjs'
import { isBotLaunch, neverRefused } from './agent-cap.mjs'


export const DEFAULT_RAISED_PRESSURE_LEVEL = 2
export const DEFAULT_PRESSURE_POLL_MS = 2_000
export const DEFAULT_PRESSURE_MAX_WAIT_MS = Infinity
export const DEFAULT_BATCH_STAGGER_MS = 5_000

export function memoryPressureLabel(level) {
  if (level === 1) return 'normal'
  if (level === 2) return 'warn'
  if (level === 4) return 'critical'
  return level >= DEFAULT_RAISED_PRESSURE_LEVEL ? 'raised' : 'unknown'
}

export function parseHostMemoryPressure(output, {
  raisedLevel = DEFAULT_RAISED_PRESSURE_LEVEL,
  observedAt = new Date().toISOString(),
} = {}) {
  const text = String(output ?? '').trim()
  if (!/^\d+$/.test(text)) {
    return { probed: false, level: null, label: null, raised: false, observedAt, error: `unparseable pressure level ${JSON.stringify(text.slice(0, 40))}` }
  }
  const level = Number(text)
  return {
    probed: true,
    level,
    label: memoryPressureLabel(level),
    raised: level >= raisedLevel,
    observedAt,
  }
}

export async function probeHostMemoryPressure({
  platform = process.platform,
  execFileImpl = execFileP,
  raisedLevel = DEFAULT_RAISED_PRESSURE_LEVEL,
  now = Date.now,
  timeoutMs = 2_000,
} = {}) {
  const observedAt = new Date(now()).toISOString()
  if (platform !== 'darwin') {
    return { probed: false, level: null, label: null, raised: false, observedAt, reason: 'non-darwin-host' }
  }
  try {
    const { stdout } = await execFileImpl('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], {
      encoding: 'utf8',
      timeout: timeoutMs,
    })
    return parseHostMemoryPressure(stdout, { raisedLevel, observedAt })
  } catch (error) {
    return {
      probed: false,
      level: null,
      label: null,
      raised: false,
      observedAt,
      error: error?.message || String(error),
    }
  }
}

export function formatMemoryPressureHoldReason({ operation, name, reading, raisedLevel = DEFAULT_RAISED_PRESSURE_LEVEL }) {
  const who = [operation || 'launch', name || null].filter(Boolean).join(' ')
  const label = reading?.label || memoryPressureLabel(reading?.level)
  return `${who} waiting: host memory pressure is raised (kern.memorystatus_vm_pressure_level=${reading?.level} [${label}], threshold >=${raisedLevel}, observed at ${reading?.observedAt || 'unknown'}); holding new agent launch until pressure drops`
}

// Only the two pressure transitions belong on the requester's mailbox.
export function mintPressureReporter({ agent_id, mailbox_id }, send) {
  if (!agent_id || !mailbox_id) return
  return (event, { reading } = {}) => {
    if (event !== 'launch-waiting' && event !== 'launch-resumed') return
    send({ type: 'mint-pressure', agent_id, mailbox_id,
      level: event === 'launch-waiting' ? reading.level : null, observed_at: reading?.observedAt })
  }
}

export function createLaunchPressureThrottle({
  probePressure = probeHostMemoryPressure,
  raisedLevel = DEFAULT_RAISED_PRESSURE_LEVEL,
  pollIntervalMs = DEFAULT_PRESSURE_POLL_MS,
  maxWaitMs = DEFAULT_PRESSURE_MAX_WAIT_MS,
  staggerIntervalMs = DEFAULT_BATCH_STAGGER_MS,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  log = () => {},
  onHold = null,
} = {}) {
  const pending = new Set()
  let raised = null
  let queue = Promise.resolve()
  let lastLaunchAtMs = null

  async function inspectPressure() {
    const reading = await probePressure()
    if (!reading || typeof reading !== 'object') {
      return { probed: false, level: null, label: null, raised: false, observedAt: new Date(now()).toISOString() }
    }
    if (reading.probed && typeof reading.raised !== 'boolean' && Number.isFinite(reading.level)) {
      return {
        ...reading,
        label: reading.label || memoryPressureLabel(reading.level),
        raised: reading.level >= raisedLevel,
        observedAt: reading.observedAt || new Date(now()).toISOString(),
      }
    }
    return reading
  }

  /**
   * Admit one agent launch through the memory-pressure gate and batch stagger.
   *
   * Bots bypass throttling so continuity infrastructure (dev, todd) never
   * deadlocks behind agent wakes. So does a launch a person asked for: they are
   * waiting. The launches after it are spaced from it as from any other.
   */
  function admit(operation, launch = {}, options = {}) {
    if (neverRefused(launch)) {
      if (!isBotLaunch(launch)) lastLaunchAtMs = now()
      return Promise.resolve({
        admittedAt: now(),
        waitedMs: 0,
        heldForMemoryPressure: false,
        holdReason: null,
        staggerWaitMs: 0,
        pressureReading: null,
        bypassed: isBotLaunch(launch) ? 'bot' : 'person',
      })
    }
    const effectiveMaxWaitMs = options.maxWaitMs ?? launch.pressureMaxWaitMs ?? maxWaitMs
    const startedAt = now()
    const name = launch.name || null
    const who = [operation, name].filter(Boolean).join(' ')
    const result = Promise.withResolvers()
    let holdReason = null
    let lastReportedLevel = null

    function status(event, reason, reading) {
      log(reason)
      try {
        launch.onLifecycleEvent?.(event, { operation, name, reason, reading })
      } catch (error) {
        log(`${who} could not report ${event}: ${error.message}`)
      }
    }

    // Share the head launch's pressure reading with everyone behind it.
    // A notification wake with no wait budget goes back to its deferred
    // queue immediately, even when an explicit start is already waiting.
    function observe(reading) {
      holdReason = formatMemoryPressureHoldReason({ operation, name, reading, raisedLevel })
      if (lastReportedLevel !== reading.level) {
        lastReportedLevel = reading.level
        status('launch-waiting', holdReason, reading)
        onHold?.({ operation, name, reading, reason: holdReason })
      }
      const elapsed = now() - startedAt
      if (elapsed >= effectiveMaxWaitMs) {
        pending.delete(observe)
        const message = `${who} held: host memory pressure is raised `
          + `(kern.memorystatus_vm_pressure_level=${reading.level} [${reading.label || memoryPressureLabel(reading.level)}], `
          + `observed at ${reading.observedAt})${elapsed > 0 ? ` after waiting ${elapsed}ms` : ''}`
        result.reject(Object.assign(new Error(message), { code: 'memory-pressure-held', reading, reason: holdReason }))
      }
    }

    if (!pending.size) raised = null
    pending.add(observe)
    if (raised) observe(raised)
    queue = queue.then(async () => {
      let staggerWaitMs = 0
      let lastReading = null

      const waitWhilePressureRaised = async () => {
        while (pending.has(observe)) {
          if (holdReason) launch.checkWaiting?.()
          lastReading = await inspectPressure()
          raised = lastReading.probed && lastReading.raised ? lastReading : null
          if (!raised) return
          for (const notify of pending) notify(raised)
          if (!pending.has(observe)) return
          await sleep(Math.min(pollIntervalMs, Math.max(1, effectiveMaxWaitMs - (now() - startedAt))))
        }
      }

      // 1. Hold while memory pressure is raised.
      await waitWhilePressureRaised()
      if (!pending.has(observe)) return

      // 2. Space out consecutive launches so simultaneous wakes do not storm.
      if (lastLaunchAtMs !== null && staggerIntervalMs > 0) {
        const remainingStagger = (lastLaunchAtMs + staggerIntervalMs) - now()
        if (remainingStagger > 0) {
          staggerWaitMs = remainingStagger
          log(`${operation || 'launch'}${launch?.name ? ` ${launch.name}` : ''} staggered by ${remainingStagger}ms (batch launch interval ${staggerIntervalMs}ms)`)
          await sleep(remainingStagger)
          // Re-check pressure after staggering in case earlier launches raised it.
          await waitWhilePressureRaised()
        }
      }

      if (!pending.has(observe)) return
      if (holdReason) launch.checkWaiting?.()
      const admittedAt = now()
      lastLaunchAtMs = admittedAt
      const waitedMs = admittedAt - startedAt
      if (holdReason) {
        status('launch-resumed', `${who} resumed after ${waitedMs}ms: host memory pressure `
          + (lastReading?.probed ? `returned to normal (level=${lastReading.level})` : 'reading unavailable'))
      }
      return {
        admittedAt,
        waitedMs,
        heldForMemoryPressure: !!holdReason,
        holdReason,
        staggerWaitMs,
        pressureReading: lastReading,
      }
    }).then(result.resolve, result.reject).finally(() => pending.delete(observe))
    return result.promise
  }

  return {
    admit,
    inspectPressure,
    lastLaunchAt: () => lastLaunchAtMs,
  }
}
