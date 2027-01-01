// Moving one agent into another project on this machine: stop it when it's idle,
// change where its records say it works, wake it there, and check. Any failure
// puts the records back and wakes it where it was.
import { existsSync, realpathSync } from 'node:fs'
import { retiredRefusal } from './retired-refusal.mjs'

const identifierOf = params => (params && typeof params === 'object'
  ? params.mint_id || params.mintId || params.fleet_id || params.fleetId || params.name
  : params)
// The ledger takes a new place for a conversation only when told it's the same one.
const conversation = facts => ({ sessionId: facts.sessionId, sessionKind: facts.launchRecipe.kind || facts.processState?.harness })
const real = path => { try { return realpathSync(path) } catch { return path } }

/**
 * Answers `move`, and `wake`, which every wake on this daemon goes through.
 * While an agent is being moved, a wake for it waits until the move is over: a
 * message arriving in the moment it's stopped would otherwise start it half moved.
 *
 * `sessionHome(facts, to)` says where the conversation has to be for the agent
 * to resume in `to`, or null when its harness finds it from anywhere.
 * `runningIn(facts)` is the folder its live process is in. `follow(facts)` reads
 * its conversation from where it is now, for what it does to show in chat.
 */
export function createAgentProjectMove({ store, ledger, wake, alive, stopWhenIdle, stop, sessionHome, moveSession, runningIn, follow = () => {}, log = console }) {
  const moving = new Map()
  const waking = new Map()

  async function heldWake(params) {
    const facts = store.resolve(identifierOf(params))
    const mintId = facts?.mintId
    while (moving.has(mintId)) await moving.get(mintId)
    if (!mintId) return wake(params)
    waking.set(mintId, (waking.get(mintId) || 0) + 1)
    try {
      if (store.get(mintId)?.launchRecipe?.move) {
        const result = await settleCutOff(mintId, true)
        if (result.held || result.undoError) throw new Error(result.undoError || 'The machine could not confirm where the agent is running.')
      }
      return await wake(params)
    } finally {
      const left = waking.get(mintId) - 1
      if (left) waking.set(mintId, left); else waking.delete(mintId)
    }
  }

  // Runs `work` with every other wake of this agent held.
  async function during(mintId, work) {
    if (moving.has(mintId)) return { held: true, reason: 'already-moving' }
    if (waking.has(mintId)) return { held: true, reason: 'waking' }
    let over
    moving.set(mintId, new Promise(resolve => { over = resolve }))
    try { return await work() } finally { moving.delete(mintId); over() }
  }

  // The move is written on the agent's own mint row before anything changes, so
  // if the daemon dies halfway, the agent's next wake can still put it back.
  function begin(facts, { to, project, wasAwake }) {
    const grant = ledger.get(facts.fleetId)
    const sessionTo = sessionHome(facts, to)
    const move = {
      project, to, from: facts.launchRecipe.cwd, wasAwake, sessionId: facts.sessionId,
      processFrom: facts.processState?.cwd ?? null,
      ledgerFrom: grant.cwd ?? null,
      grantFrom: grant.permissionGrant,
      recipeGrantFrom: facts.launchRecipe.permissionGrant ?? null,
      ...(sessionTo && sessionTo !== facts.sessionPath ? {
        conversation: conversation(facts), sessionFrom: facts.sessionPath, sessionTo,
        companion: existsSync(facts.sessionPath.replace(/\.jsonl$/, '')),
      } : {}),
    }
    store.updateLaunchRecipe(facts.mintId, { ...facts.launchRecipe, move })
  }

  function change(facts, to, permissionGrant) {
    const { move } = store.get(facts.mintId).launchRecipe
    if (move.sessionTo) {
      moveSession(move.sessionFrom, move.sessionTo)
      store.updateSessionFacts(facts.mintId, { sessionPath: move.sessionTo })
      ledger.setSessionSync(facts.fleetId, { ...conversation(facts), sessionPath: move.sessionTo })
    }
    store.updateWorkingDirectories(facts.mintId, { launchCwd: to, processCwd: to })
    ledger.setWorkingDirectorySync(facts.fleetId, to)
    ledger.setSync(facts.fleetId, { permissionGrant, source: 'project-move' })
    store.updateLaunchRecipe(facts.mintId, { ...store.get(facts.mintId).launchRecipe, permissionGrant })
  }

  // Each value goes back to what it was, however many of them had changed.
  function putBack(mintId) {
    const facts = store.get(mintId)
    const move = facts?.launchRecipe?.move
    if (!move) return
    if (move.sessionTo) {
      moveSession(move.sessionTo, move.sessionFrom, { unlessThere: true, companion: move.companion })
      store.updateSessionFacts(mintId, { sessionId: move.conversation.sessionId, sessionPath: move.sessionFrom })
      ledger.setSessionSync(facts.fleetId, { ...move.conversation, sessionPath: move.sessionFrom })
    }
    ledger.setSync(facts.fleetId, { permissionGrant: move.grantFrom, source: 'project-move-undone' })
    ledger.setWorkingDirectorySync(facts.fleetId, move.ledgerFrom)
    store.updateWorkingDirectories(mintId, { processCwd: move.processFrom })
    const recipe = store.get(mintId).launchRecipe
    store.updateLaunchRecipe(mintId, { ...recipe, cwd: move.from, permissionGrant: move.recipeGrantFrom })
  }

  const finish = mintId => {
    const { move: _, ...recipe } = store.get(mintId).launchRecipe
    store.updateLaunchRecipe(mintId, recipe)
  }

  // An inconclusive probe is never permission to change files or kill a process.
  const uncertain = { held: true, reason: 'checking-process' }
  const checking = { ...uncertain, started: true }

  async function observe(facts) {
    const awake = await alive(facts)
    if (awake === false) return { awake, folder: null }
    if (awake !== true) return null
    const folder = await runningIn(facts)
    return folder ? { awake, folder: real(folder) } : null
  }

  // A replay without a move marker must still verify where the process is.
  async function location(facts, to) {
    const state = await observe(facts)
    if (!state) return checking
    if (state.folder === real(to) && real(facts.launchRecipe.cwd) === real(to)) {
      return { ok: true, from: null, to, permissionGrant: facts.launchRecipe.permissionGrant }
    }
    return { ok: false, awake: state.awake, folder: state.folder,
      error: state.awake ? `It is running in ${state.folder}.` : 'The agent is asleep.' }
  }

  async function move({ mint_id: mintId, to, project, permissionGrant, reconcile = false, validate }) {
    return during(mintId, async () => {
      const before = store.get(mintId)
      const retired = retiredRefusal(before, mintId)
      if (retired) throw retired
      if (!before?.launchRecipe?.cwd || !before.sessionId || !ledger.get(before.fleetId)) throw new Error(`${before?.friendlyName || mintId} has no conversation on this machine to move`)
      if (before.launchRecipe.move) {
        const prior = before.launchRecipe.move
        const result = await settleCutOff(mintId)
        if (result.ok && prior.project !== project) return { ok: false, awake: true, folder: prior.to, error: `The earlier move to ${prior.project} finished first.` }
        return result
      }
      if (reconcile || real(before.launchRecipe.cwd) === real(to)) return location(before, to)
      const state = await observe(before)
      if (!state) return uncertain
      if (state.awake && state.folder !== real(before.launchRecipe.cwd)) {
        return { ok: false, folder: state.folder, error: `It is running in ${state.folder}. Its records say ${before.launchRecipe.cwd}.` }
      }
      await validate?.()
      begin(before, { to, project, wasAwake: state.awake })
      let step = 'stop'
      let owned
      try {
        if (state.awake) {
          const stopped = await stopWhenIdle(before)
          if (stopped?.held) { finish(mintId); return stopped }
          if (stopped?.unknown) return checking
          if (!stopped?.ok) throw new Error(stopped?.error || stopped?.reason || 'The agent could not be stopped.')
        }
        const stopped = await alive(store.get(mintId))
        if (stopped == null) return checking
        if (stopped) throw new Error('The original process is still there.')
        step = 'change'
        await validate?.()
        change(before, to, permissionGrant)
        step = 'wake'
        const woke = await wake({ mint_id: mintId, onMovePane: pane => { owned = pane } })
        if (woke?.ok === false || woke?.incomplete) throw new Error(woke.error || woke.incomplete || 'it did not start')
        const facts = store.get(mintId)
        if (facts.sessionId !== before.sessionId) throw new Error(`it started conversation ${facts.sessionId}, not its own, ${before.sessionId}`)
        const after = await observe(facts)
        if (!after) return checking
        if (!after.awake) throw new Error('no process was running afterwards')
        if (after.folder !== real(to)) throw new Error(`it is running in ${after.folder}, not ${to}`)
        follow(facts)
        finish(mintId)
        return { ok: true, from: before.launchRecipe.cwd, to }
      } catch (error) {
        log.warn?.(`agent move failed: ${before.friendlyName} -> ${to} at ${step}: ${error.message}`)
        const reason = error.message === `wake did not produce a live runtime for ${mintId}`
          ? 'The agent closed during startup.' : error.message
        return settleCutOff(mintId, false, { step, error: reason }, owned)
      }
    })
  }

  // Keep the old location on the mint until both the records and the process
  // agree. A wake arriving during recovery will itself do the restart.
  async function settleCutOff(mintId, waking = false, failure = null, owned = null) {
    const facts = store.get(mintId)
    const { to, from, wasAwake, sessionId } = facts.launchRecipe.move
    const failed = { ok: false, ...failure, error: failure?.error || 'The move was interrupted.' }
    try {
      let state = await observe(facts)
      if (!state) return checking
      if (state.awake && !failure && state.folder === real(to) && real(facts.launchRecipe.cwd) === state.folder && facts.sessionId === sessionId) {
        follow(facts)
        finish(mintId)
        return { ok: true, from, to, permissionGrant: facts.launchRecipe.permissionGrant }
      }
      if (state.awake && owned) {
        const stopped = await stop(owned)
        if (stopped?.confirmedGone === false) throw new Error(stopped.reason)
        state = await observe(store.get(mintId))
        if (!state) return checking
      }
      if (state.awake) {
        if (state.folder !== real(from) || real(facts.launchRecipe.cwd) !== state.folder || facts.sessionId !== sessionId) {
          throw new Error(`The agent is running in ${state.folder}. Its files were left in place.`)
        }
      } else {
        putBack(mintId)
        if (wasAwake && !waking) {
          const woke = await wake({ mint_id: mintId })
          state = await observe(store.get(mintId))
          if (!state) return checking
          if (!woke?.ok || state.folder !== real(from) || store.get(mintId).sessionId !== sessionId) throw new Error(woke?.error || 'It did not start again in its original folder.')
          follow(store.get(mintId))
        }
      }
      finish(mintId)
      return { ...failed, back: true, awake: state.awake, folder: state.folder }
    } catch (undo) {
      return { ...failed, undoError: undo.message }
    }
  }

  return { wake: heldWake, move }
}
