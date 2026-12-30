export const NO_CAP = null

function bindingsForDaemon(processBindings, daemonKey) {
  const rows = []
  for (const row of processBindings) {
    if (!row || !row.tmuxSession) continue
    if (daemonKey && row.daemonKey !== daemonKey) continue
    rows.push(row)
  }
  return rows
}

function seenAt(row) {
  const value = Date.parse(row?.lastSeen || row?.updatedAt || '')
  return Number.isFinite(value) ? value : 0
}

// One awake agent per live tmux session: the binding that currently occupies it.
//
// A binding records a session by name, and names are reused -- `fleet-dev` and
// `fleet-chief` are stable seats that many successive processes have held. So
// "this binding's session name is live" is true of every binding that ever held
// the name, including ones whose process exited weeks ago. Occupancy is what
// separates them: the most recently seen binding on a live session is the one
// running in it, and the rest are history that happens to share a name.
export function awakeLocalAgentBindings({ processBindings = [], sessionNames = [], daemonKey = null } = {}) {
  const live = new Set(sessionNames)
  const occupant = new Map()
  for (const row of bindingsForDaemon(processBindings, daemonKey)) {
    if (!live.has(row.tmuxSession)) continue
    const held = occupant.get(row.tmuxSession)
    if (!held || seenAt(row) > seenAt(held)) occupant.set(row.tmuxSession, row)
  }
  return [...occupant.values()]
}

// Callers supply sessions whose runtime was verified, including unjoined or
// unbound runtimes. A live pane alone can be a bare diagnostic shell.
//
// `probed: false` means the tmux probe failed. Returning 0 there would read as
// an empty box and let every launch through, so it returns null and the caller
// refuses instead.
export function countAwakeLocalAgents({ sessionNames = [], probed = true } = {}) {
  if (!probed) return null
  return new Set(sessionNames).size
}

// Bots are continuity infrastructure: the fleet's lint, grammar, nobody, todd
// and dev seats are meant to outlast the agents around them. A ceiling that can
// refuse a bot's restart takes one down for as long as the box stays full, and
// takes it down silently, which is the opposite of what a bot is for. They still
// count toward the cap -- they are real load on the box, and the number should
// say so -- but a bot launch is never the one that gets refused.
export function isBotLaunch({ kind = null, harness = null } = {}) {
  const bot = value => String(value || '').trim().toLowerCase() === 'bot'
  return bot(kind) || bot(harness)
}

export function agentCapFromConfig(config) {
  const value = config?.agentCap
  if (value === undefined || value === null) return NO_CAP
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`daemon.yaml: agentCap must be a non-negative integer or absent (got ${JSON.stringify(value)})`)
  }
  return value
}

// What `tlda agent cap [N|none]` was asked to do.
//
// A missing positional is `null`, not `undefined`, so a truthiness or
// `=== undefined` test reads a bare `tlda agent cap` as "set the cap to
// nothing" and writes 0 into daemon.yaml. A read command must never write, so
// absence is checked explicitly and is the only thing that yields `read`.
export function agentCapCommandPlan(positional) {
  if (positional === null || positional === undefined || positional === '') return { action: 'read' }
  const raw = String(positional).trim()
  if (raw.toLowerCase() === 'none') return { action: 'clear' }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`agent cap takes a non-negative whole number or \`none\` (got ${JSON.stringify(positional)})`)
  }
  return { action: 'set', cap: Number(raw) }
}

export function agentCapEvidence({
  runtimeSessions = [], launches = [], uncertain = [], probeError = null, observedAt = null,
} = {}) {
  return ` Runtime sessions: ${runtimeSessions.join(', ') || '(none)'}. `
    + `In-flight launches: ${launches.join(', ') || '(none)'}. `
    + `Uncertain probes: ${uncertain.join('; ') || probeError || '(none)'}.`
    + (observedAt ? ` Observed at ${observedAt}.` : '')
}

export function agentCapRefusal(operation, census = {}) {
  const { cap = NO_CAP, awake = null, daemonKey = null } = census
  if (cap === NO_CAP || (awake !== null && awake < cap)) return null
  const where = daemonKey || 'this daemon'
  const evidence = agentCapEvidence(census)
  if (awake === null) {
    return `${operation} refused: agent cap is ${cap} and the runtime/tmux probe for ${where} failed, `
      + 'so the number of awake agents is unknown. An unknown count is refused rather than '
      + `read as an empty box.${evidence}`
  }
  return `${operation} refused: ${awake} slot${awake === 1 ? '' : 's'} occupied on ${where}, cap is ${cap}. `
    + 'Nothing was queued — this launch is declined, not deferred. '
    + `Hibernate one, or raise the ceiling with \`tlda agent cap ${awake + 1}\`.${evidence}`
}

// Reservations exist only while actual launch calls are in progress. They are
// not mint rows, and have no durable or timeout-based afterlife. Serialize the
// probe and reservation together, never the process launch itself.
export function createAgentCapGate({
  readCap, probe, daemonKey,
  terminate = null,
  launchThrottle = null,
  log = () => {},
  runtimeTimeoutMs = 5 * 60_000,
  runtimePollMs = 500,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const inFlight = new Set()
  let checking = Promise.resolve()
  function underAdmissionLock(execute) {
    const attempt = checking.then(execute)
    checking = attempt.catch(() => {}) // A refusal must not poison later admission.
    return attempt
  }
  const hasLaunchedRuntime = (state, slot) => slot.paneId
    ? !!state.runtimePanes?.some(pane => pane.session === slot.session && pane.paneId === slot.paneId)
    : !!state.names?.includes(slot.session)
  // Called only while holding the admission mutex. A census and all removals
  // based on it must precede the next admission's census as one operation.
  async function observeRuntimesLocked() {
    const state = await probe()
    for (const slot of inFlight) {
      if (!slot.stopping && !slot.retained && slot.session && hasLaunchedRuntime(state, slot)) {
        slot.observed = true
        // Keep ownership of a named pane through the callback. A later
        // observation can still see its exit before wake returns.
        if (!slot.starting) inFlight.delete(slot)
      } else if (slot.retained && state.panesProbed && (slot.paneId
        ? !(state.paneIds || []).includes(slot.paneId)
        : !(state.sessionNames || []).includes(slot.session))) {
        // A later successful census can establish the absence that a failed
        // cleanup probe could not. Never substitute a failed probe for this.
        slot.terminated = true
        inFlight.delete(slot)
      }
    }
    return state
  }
  const observeRuntimes = () => underAdmissionLock(observeRuntimesLocked)
  function takeSlot(operation, launch) {
    const timeoutMs = typeof runtimeTimeoutMs === 'function' ? runtimeTimeoutMs() : runtimeTimeoutMs
    const slot = { operation, name: launch.name || null, session: null, paneId: null, starting: false, observed: false, retained: false, terminated: false, deadline: now() + timeoutMs }
    inFlight.add(slot)
    async function stopAndVerify(reason, { deadOnly = false } = {}) {
      const stopping = await underAdmissionLock(() => {
        // Once this runtime has been observed, an inconclusive census cannot
        // authorize cleanup of a live pane. Only an observed exit can proceed.
        if (slot.terminated || !slot.starting || (!deadOnly && slot.observed)) return false
        slot.stopping = true
        inFlight.add(slot)
        return true
      })
      if (!stopping) return
      let outcome
      try {
        outcome = await terminate?.({ session: slot.session, paneId: slot.paneId, ...(deadOnly ? { deadOnly } : {}) })
      } catch (error) {
        outcome = { confirmedGone: false, reason: error.message }
      }
      if (!outcome?.confirmedGone) {
        await underAdmissionLock(() => {
          slot.retained = true
          slot.retainedReason = outcome?.reason || 'no verified termination result'
        })
        throw Object.assign(new Error(
          `${reason} Termination of this launch's pane ${slot.paneId || '(unobserved)'} in ${slot.session} could not be verified: `
          + `${outcome?.reason || 'no verified termination result'}. Its cap reservation is retained.`,
        ), { code: 'launch-termination-unverified', reservationRetained: true })
      }
      await underAdmissionLock(() => {
        slot.terminated = true
        slot.retained = false
        inFlight.delete(slot)
      })
    }
    async function accountForFailure(deadOnly = false) {
      if ((!deadOnly && slot.observed) || slot.terminated || !slot.starting) return
      let state = null
      let probeError = null
      try { state = await observeRuntimes() } catch (error) { probeError = error.message }
      if (deadOnly && state && hasLaunchedRuntime(state, slot)) return
      const reason = deadOnly ? `${operation} observed its launched pane exit.` : `${operation} failed before its harness was observed.`
      await stopAndVerify(`${reason}${probeError ? ` Census failed: ${probeError}.` : ''}`, { deadOnly })
    }
    // One session holds at most one starting or retained reservation. A
    // retained slot names a session whose cleanup could not be verified; a
    // second launch into that session can only fail the same way and would
    // hold a second slot for the same pane, so it is refused before it starts.
    function claimSession(session) {
      for (const other of inFlight) {
        if (other === slot || other.session !== session || !(other.retained || other.starting)) continue
        throw Object.assign(new Error(
          `${operation} refused: tmux session ${session} already holds a cap reservation from `
          + `${other.operation} ${other.name || '(unnamed)'}`
          + (other.retained
            ? ` whose termination could not be verified (${other.retainedReason}). It is released when a census shows `
              + `${other.paneId ? `pane ${other.paneId}` : `session ${session}`} gone.`
            : ' that is still starting.'),
        ), { code: 'launch-session-reserved' })
      }
      slot.session = session
    }
    return {
      setSession: claimSession,
      markStarting: session => {
        claimSession(session)
        slot.starting = true
        slot.observed = false
        inFlight.add(slot)
      },
      // The launcher declined without creating or respawning a pane, so this
      // launch owns nothing in the session and has nothing to terminate.
      markNotStarted: () => { if (!slot.paneId) slot.starting = false },
      setPane: paneId => { slot.paneId = paneId; slot.starting = true; slot.observed = false },
      release: () => underAdmissionLock(() => { if (!slot.retained) inFlight.delete(slot) }),
      accountForFailure,
      async fail(error) {
        if (error?.reservationRetained) throw error
        const deadOnly = error?.code === 'launch-runtime-exited'
        try { await accountForFailure(deadOnly) } catch (cleanupError) {
          cleanupError.message = `${error.message} ${cleanupError.message}`
          cleanupError.cause = error
          if (deadOnly) cleanupError.code = error.code
          throw cleanupError
        }
        throw error
      },
      async waitForRuntime() {
        if (readCap() === NO_CAP) return // Unlimited launches retain their existing return behavior.
        if (!slot.session) return // No process was created (for example an already-live legacy spawn).
        while (slot.paneId || !slot.observed) {
          const state = await observeRuntimes()
          const exit = state.panesProbed && slot.paneId && state.deadPanes?.find(pane =>
            pane.session === slot.session && pane.paneId === slot.paneId)
          if (exit) {
            const outcome = exit.signal ? `signal ${exit.signal}` : `status ${exit.status ?? 'unknown'}`
            throw Object.assign(new Error(
              `${operation} observed its launched pane ${slot.paneId} in ${slot.session} exit (${outcome}). `
              + `Observed at ${state.observedAt || new Date(now()).toISOString()}.`,
            ), { code: 'launch-runtime-exited' })
          }
          if (slot.paneId ? hasLaunchedRuntime(state, slot) : slot.observed) return
          const remaining = slot.deadline - now()
          if (remaining <= 0) {
            await stopAndVerify(`${operation} exceeded its ${timeoutMs}ms runtime-observation deadline.`)
            throw Object.assign(new Error(
              `${operation} gave up waiting for a verified harness runtime in ${slot.session} after ${timeoutMs}ms. `
              + `Runtime sessions: ${(state.names || []).join(', ') || '(none)'}. `
              + `Uncertain probes: ${(state.uncertain || []).join('; ') || '(none)'}. `
              + `Observed at ${state.observedAt || new Date(now()).toISOString()}.`,
            ), { code: 'launch-runtime-unobserved' })
          }
          await sleep(Math.min(runtimePollMs, remaining))
        }
      },
    }
  }
  async function reserve(operation, launch = {}, pressureOptions) {
    if (launchThrottle) {
      await launchThrottle.admit(operation, launch, pressureOptions)
    }
    // No cap means no reservation, observation wait, or launch cleanup added
    // by this gate. Preserve the uncapped path, including its errors.
    if (readCap() === NO_CAP) return null
    return underAdmissionLock(async () => {
      const cap = readCap()
      if (cap === NO_CAP) return null
      // One agent has at most one runtime, so its launches hold at most one
      // slot. A second launch of an agent already in flight was taking another:
      // at 2026-12-05T05:11Z three wakes of classroom-deputy-sol held three of
      // mini:testing's 24, and the cap refused everyone else. Refused before
      // it takes a slot, saying which launch holds it.
      const holder = launch.name ? [...inFlight].find(slot => slot.name === launch.name) : null
      if (holder) {
        throw Object.assign(new Error(
          `${operation} ${launch.name} refused: ${holder.operation} ${launch.name} is already in flight `
          + `${holder.session ? `[${holder.session}]` : '[session not assigned]'}`
          + `${holder.retained ? `, its termination unverified (${holder.retainedReason})` : ''}. `
          + 'One agent holds at most one launch slot.',
        ), { code: 'launch-agent-in-flight' })
      }
      // Bots share the mutex but bypass refusal; they remain exempt at a full cap.
      if (!isBotLaunch(launch)) {
        let state
        try {
          state = await observeRuntimesLocked()
        } catch (error) {
          state = { probed: false, uncertain: [error.message], observedAt: new Date(now()).toISOString() }
        }
        const runtimes = new Set(state.names || [])
        const pending = [...inFlight].filter(slot => !hasLaunchedRuntime(state, slot))
        const census = {
          cap,
          awake: state.probed ? runtimes.size + pending.length : null,
          daemonKey,
          runtimeSessions: [...runtimes],
          launches: pending.map(slot => `${slot.operation} ${slot.name || '(unnamed)'}${slot.session ? ` [${slot.session}]` : ' [session not assigned]'}`),
          uncertain: [...(state.uncertain || []), ...pending.filter(slot => slot.retained).map(slot => `${slot.session}: termination unverified (${slot.retainedReason})`)],
          observedAt: state.observedAt,
        }
        const refusal = agentCapRefusal(operation, census)
        if (refusal) throw Object.assign(new Error(refusal), { code: 'cap-refused', census })
      }
      return takeSlot(operation, launch)
    })
  }
  // Only admission waits in line. The census mutex must remain available to
  // release slots, recover runtimes and let continuity bots start.
  let tail = null
  const waiting = new Set()
  async function waitForSlot(operation, launch = {}) {
    // Notification remedies have their own deferred queue and must return
    // their first hold to it immediately.
    if (isBotLaunch(launch) || launch.pressureMaxWaitMs === 0) return reserve(operation, launch)
    const name = launch.name
    const who = [operation, name].filter(Boolean).join(' ')
    if (name && waiting.has(name)) {
      throw Object.assign(new Error(`${who} already has a launch waiting for capacity`), { code: 'launch-agent-in-flight' })
    }
    const previous = tail
    let next
    const turn = tail = new Promise(resolve => { next = resolve })
    if (name) waiting.add(name)
    let lastHold
    function status(event, reason) {
      log(reason)
      try {
        launch.onLifecycleEvent?.(event, { operation, name, reason })
      } catch (error) {
        log(`${who} failed to report ${event}: ${error.message}`)
      }
    }
    function hold(key, reason) {
      if (lastHold !== key) status('launch-waiting', reason)
      lastHold = key
    }
    try {
      if (previous) {
        hold('queued', `${who} waiting for an earlier launch on ${daemonKey}`)
        await previous
      }
      for (;;) {
        launch.checkWaiting?.()
        try {
          const slot = await reserve(operation, launch, { maxWaitMs: 0, reportHold: false })
          if (lastHold) status('launch-resumed', `${who} admitted on ${daemonKey} after waiting for capacity`)
          return slot
        } catch (error) {
          if (error.code === 'memory-pressure-held') {
            hold('pressure-' + error.reading.level, error.reason)
          } else if (error.code === 'cap-refused') {
            const { awake, cap, uncertain, observedAt } = error.census
            const detail = awake == null
              ? `awake count unavailable (${uncertain.join(', ') || 'runtime probe failed'})`
              : `${awake} slots occupied, cap ${cap}`
            hold(detail, `${who} waiting on ${daemonKey}: ${detail} at ${observedAt || new Date(now()).toISOString()}`)
          } else {
            throw error
          }
        }
        await sleep(2_000)
      }
    } finally {
      if (name) waiting.delete(name)
      if (tail === turn) tail = null
      next()
    }
  }
  async function run(operation, launch, execute) {
    const slot = await waitForSlot(operation, launch)
    if (!slot) return execute(null)
    try {
      const result = await execute(slot)
      await slot.waitForRuntime()
      return result
    } catch (error) {
      return await slot.fail(error)
    } finally { await slot.release() }
  }
  // A census on request: the running sessions, and how many slots are taken
  // (running agents plus launches still in flight) against the cap.
  function census() {
    return underAdmissionLock(async () => {
      const state = await observeRuntimesLocked()
      const names = new Set(state.names || [])
      const pending = [...inFlight].filter(slot => !hasLaunchedRuntime(state, slot))
      return { probed: !!state.probed, names: [...names], awake: names.size + pending.length, cap: readCap() }
    })
  }
  return { reserve, waitForSlot, run, census }
}
