// Moving one agent into another project on this machine: stop it when it's idle,
// change where its records say it works, wake it there, and check. Any failure
// puts the records back and wakes it where it was.
import { realpathSync } from 'node:fs'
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
      if (store.get(mintId)?.launchRecipe?.move) await settleCutOff(mintId)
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
  function begin(facts, { to, project, permissionGrant }) {
    const grant = ledger.get(facts.fleetId)
    const sessionTo = sessionHome(facts, to)
    const move = {
      project, to, from: facts.launchRecipe.cwd,
      processFrom: facts.processState?.cwd ?? null,
      ledgerFrom: grant.cwd ?? null,
      grantFrom: grant.permissionGrant,
      recipeGrantFrom: facts.launchRecipe.permissionGrant ?? null,
      ...(sessionTo && sessionTo !== facts.sessionPath ? { conversation: conversation(facts), sessionFrom: facts.sessionPath, sessionTo } : {}),
    }
    store.updateLaunchRecipe(facts.mintId, { ...facts.launchRecipe, move })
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
      moveSession(move.sessionTo, move.sessionFrom, { unlessThere: true })
      store.updateSessionFacts(mintId, { sessionId: move.conversation.sessionId, sessionPath: move.sessionFrom })
      ledger.setSessionSync(facts.fleetId, { ...move.conversation, sessionPath: move.sessionFrom })
    }
    ledger.setSync(facts.fleetId, { permissionGrant: move.grantFrom, source: 'project-move-undone' })
    ledger.setWorkingDirectorySync(facts.fleetId, move.ledgerFrom)
    store.updateWorkingDirectories(mintId, { processCwd: move.processFrom })
    const { move: _, ...recipe } = store.get(mintId).launchRecipe
    store.updateLaunchRecipe(mintId, { ...recipe, cwd: move.from, permissionGrant: move.recipeGrantFrom })
  }

  const finish = mintId => {
    const { move: _, ...recipe } = store.get(mintId).launchRecipe
    store.updateLaunchRecipe(mintId, recipe)
  }

  async function arrived(before, woke) {
    if (woke?.ok === false) throw new Error(woke.error || 'it did not start')
    if (woke?.incomplete) throw new Error(woke.incomplete)
    const facts = store.get(before.mintId)
    if (!await alive(facts)) throw new Error('no process was running afterwards')
    if (facts.sessionId !== before.sessionId) throw new Error(`it started conversation ${facts.sessionId}, not its own, ${before.sessionId}`)
    const folder = await runningIn(facts)
    const { to } = facts.launchRecipe.move
    if (!folder || real(folder) !== real(to)) throw new Error(`it is running in ${folder || 'a folder that could not be read'}, not ${to}`)
  }

  async function move({ mint_id: mintId, to, project, permissionGrant }) {
    return during(mintId, async () => {
      if (store.get(mintId)?.launchRecipe?.move) await settleCutOff(mintId)
      const before = store.get(mintId)
      const retired = retiredRefusal(before, mintId)
      if (retired) throw retired
      if (!before?.launchRecipe?.cwd || !before.sessionId || !ledger.get(before.fleetId)) throw new Error(`${before?.friendlyName || mintId} has no conversation on this machine to move`)
      // Asked again after the answer to an earlier move was lost.
      if (real(before.launchRecipe.cwd) === real(to)) return { ok: true, from: null, to }
      const wasAwake = await alive(before)
      if (wasAwake) {
        const stopped = await stopWhenIdle(before)
        if (stopped?.held) return stopped
        if (stopped?.ok === false || await alive(before)) return { ok: false, step: 'stop', error: stopped?.error || stopped?.reason || 'its process was still there', back: true }
      }
      let step = 'change'
      try {
        begin(before, { to, project, permissionGrant })
        step = 'wake'
        await arrived(before, await wake({ mint_id: mintId }))
        follow(store.get(mintId))
        finish(mintId)
        log.info?.(`agent moved: ${before.friendlyName} ${before.launchRecipe.cwd} -> ${to}`)
        return { ok: true, from: before.launchRecipe.cwd, to }
      } catch (error) {
        log.warn?.(`agent move failed: ${before.friendlyName} -> ${to} at ${step}: ${error.message}`)
        // The wake error names the mint in the log. Give the person the
        // observation, preserving any more specific explanation from launch.
        const reason = error.message === `wake did not produce a live runtime for ${mintId}`
          ? 'The agent closed during startup.'
          : error.message
        try {
          if (await alive(store.get(mintId))) {
            await stop(store.get(mintId))
            if (await alive(store.get(mintId))) throw new Error('the process started in the new folder could not be stopped')
          }
          putBack(mintId)
          if (wasAwake) {
            const woke = await wake({ mint_id: mintId })
            if (woke?.ok === false || !await alive(store.get(mintId))) throw new Error(woke?.error || 'it did not start again')
            follow(store.get(mintId))
          }
          return { ok: false, step, error: reason, back: true, awake: wasAwake }
        } catch (undo) {
          return { ok: false, step, error: reason, back: !store.get(mintId).launchRecipe.move, awake: false, undoError: undo.message }
        }
      }
    })
  }

  // A daemon died during this move. It's put back, unless the agent had arrived.
  async function settleCutOff(mintId) {
    const facts = store.get(mintId)
    const { to } = facts.launchRecipe.move
    if (await alive(facts)) {
      const folder = await runningIn(facts)
      if (folder && real(folder) === real(to)) return finish(mintId)
      throw new Error(`the move of ${facts.friendlyName} to ${to} was cut off, and it is running in ${folder || 'a folder that could not be read'}; its records were left as they are`)
    }
    putBack(mintId)
    log.warn?.(`the move of ${facts.friendlyName} to ${to} was cut off and has been put back`)
  }

  return { wake: heldWake, move }
}
