// Memory-pressure launch throttling and batch launch staggering.
//
// Prevents the Dec 28 lock-up shape (about a dozen agents launching at once
// while host memory pressure is already raised, driving load to 45 on 10 cores):
//
//  1. Before admitting any non-bot agent launch (`wake`, `mint`, `spawn`),
//     probe host memory pressure (`sysctl -n kern.memorystatus_vm_pressure_level`
//     on macOS). While pressure is raised (`level >= raisedLevel`, default 2),
//     hold the launch and report *why* (naming memory pressure and the observed
//     reading). Resume once pressure returns below the threshold, or fail with
//     `code: 'memory-pressure-held'` if `maxWaitMs` elapses (so deferred wakes
//     can re-queue without hanging).
//  2. Space out consecutive non-bot launches by `staggerIntervalMs` so
//     simultaneous multi-agent wakes cannot trigger a launch storm.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isBotLaunch } from './agent-cap.mjs'

const execFileP = promisify(execFile)

export const DEFAULT_RAISED_PRESSURE_LEVEL = 2
export const DEFAULT_PRESSURE_POLL_MS = 2_000
export const DEFAULT_PRESSURE_MAX_WAIT_MS = 60_000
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
  let queue = Promise.resolve()
  let lastLaunchAtMs = null

  function serialize(fn) {
    const attempt = queue.then(fn)
    queue = attempt.catch(() => {})
    return attempt
  }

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
   * deadlocks behind agent wakes.
   */
  function admit(operation, launch = {}, options = {}) {
    if (isBotLaunch(launch)) {
      return Promise.resolve({
        admittedAt: now(),
        waitedMs: 0,
        heldForMemoryPressure: false,
        holdReason: null,
        staggerWaitMs: 0,
        pressureReading: null,
        bypassed: 'bot',
      })
    }
    const effectiveMaxWaitMs = options.maxWaitMs ?? launch.pressureMaxWaitMs ?? maxWaitMs
    return serialize(async () => {
      const startedAt = now()
      let heldForMemoryPressure = false
      let holdReason = null
      let lastReportedLevel = null
      let staggerWaitMs = 0
      let lastReading = null

      const waitWhilePressureRaised = async () => {
        while (true) {
          const reading = await inspectPressure()
          lastReading = reading
          if (!reading.probed || !reading.raised) return
          heldForMemoryPressure = true
          holdReason = formatMemoryPressureHoldReason({
            operation,
            name: launch?.name || null,
            reading,
            raisedLevel,
          })
          if (lastReportedLevel !== reading.level) {
            lastReportedLevel = reading.level
            log(holdReason)
            onHold?.({ operation, name: launch?.name || null, reading, reason: holdReason })
          }
          const elapsed = now() - startedAt
          if (effectiveMaxWaitMs <= 0 || elapsed >= effectiveMaxWaitMs) {
            const timeoutMessage = `${operation || 'launch'}${launch?.name ? ` ${launch.name}` : ''} held: host memory pressure is raised `
              + `(kern.memorystatus_vm_pressure_level=${reading.level} [${reading.label || memoryPressureLabel(reading.level)}], `
              + `observed at ${reading.observedAt})${elapsed > 0 ? ` after waiting ${elapsed}ms` : ''}`
            throw Object.assign(new Error(timeoutMessage), {
              code: 'memory-pressure-held',
              reading,
              reason: holdReason,
            })
          }
          const step = Math.min(pollIntervalMs, Math.max(1, effectiveMaxWaitMs - elapsed))
          await sleep(step)
        }
      }

      // 1. Hold while memory pressure is raised.
      await waitWhilePressureRaised()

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

      const admittedAt = now()
      lastLaunchAtMs = admittedAt
      const waitedMs = admittedAt - startedAt
      if (heldForMemoryPressure) {
        log(`${operation || 'launch'}${launch?.name ? ` ${launch.name}` : ''} resumed after ${waitedMs}ms: host memory pressure returned to normal (level=${lastReading?.level ?? '?'})`)
      }
      return {
        admittedAt,
        waitedMs,
        heldForMemoryPressure,
        holdReason,
        staggerWaitMs,
        pressureReading: lastReading,
      }
    })
  }

  return {
    admit,
    inspectPressure,
    lastLaunchAt: () => lastLaunchAtMs,
  }
}
