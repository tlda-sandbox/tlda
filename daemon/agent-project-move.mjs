import { existsSync, statSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { retiredRefusal } from './retired-refusal.mjs'

const companion = file => file.replace(/\.jsonl$/, '')

// Only a normal wake launches a process. Both wake and the liveness sweep
// finish an outstanding move under the same per-agent lock.
export function createAgentProjectMove({ store, ledger, wake, alive, validate, sessionHome, moveSession, follow, changed, log = console }) {
  const active = new Map()
  const waiting = new Set()
  async function exclusive(id, work) {
    while (active.has(id)) await active.get(id)
    let release
    active.set(id, new Promise(resolve => { release = resolve }))
    try { return await work() } finally { active.delete(id); release() }
  }

  function save(id, move, patch = {}) {
    const facts = store.get(id)
    const saved = store.updateLaunchRecipe(id, { ...facts.launchRecipe, ...patch, move }).launchRecipe
    if (!isDeepStrictEqual(saved.move, move) || (patch.cwd && (saved.cwd !== patch.cwd || !isDeepStrictEqual(saved.permissionGrant, patch.permissionGrant)))) {
      throw new Error('The machine could not save the move and its permission.')
    }
    if (move?.state === 'waiting') waiting.add(facts.fleetId)
    else waiting.delete(facts.fleetId)
  }

  function place(facts, sessionPath, cwd, processCwd, permissionGrant) {
    const { mintId, fleetId, sessionId } = facts
    store.updateSessionFacts(mintId, { sessionPath })
    store.updateWorkingDirectories(mintId, { processCwd })
    ledger.setSessionSync(fleetId, { sessionId, sessionKind: facts.launchRecipe.kind, sessionPath })
    ledger.setWorkingDirectorySync(fleetId, cwd)
    ledger.setSync(fleetId, { permissionGrant, source: 'project-move' })
    const saved = store.get(mintId)
    const grant = ledger.get(fleetId)
    if (saved.sessionId !== sessionId || saved.sessionPath !== sessionPath || saved.processState.cwd !== processCwd ||
        grant.sessionId !== sessionId || grant.sessionPath !== sessionPath || grant.cwd !== cwd ||
        !isDeepStrictEqual(grant.permissionGrant, permissionGrant) || !statSync(sessionPath).isFile()) {
      throw new Error('The saved conversation, folder and permission did not match.')
    }
  }

  // Until commit the recipe retains its original cwd and permission. A crash
  // leaves enough on that same row to undo either rename and the ledger writes.
  function fail(facts, error) {
    const { move } = facts.launchRecipe
    if (move.state === 'moving') {
      moveSession(move.dest, move.src, { unlessThere: true, companion: move.companion })
      place(facts, move.src, move.cwd, move.processCwd, move.grant)
    }
    save(facts.mintId, { state: 'failed', project: move.project, error })
  }

  async function settle(id) {
    const before = store.get(id)
    const move = before?.launchRecipe?.move
    if (move?.state === 'moving') return fail(before, 'The machine restarted during the move.')
    if (move?.state !== 'waiting' || await alive(before) !== false) return
    try {
      await validate(move)
      const facts = store.get(id)
      if (facts.launchRecipe.move?.id !== move.id) return
      const retired = retiredRefusal(facts, id)
      if (retired) throw retired
      const row = ledger.get(facts.fleetId)
      const src = facts.sessionPath
      const dest = sessionHome(facts, move.to)
      if (!src || !statSync(src).isFile() || row?.sessionId !== facts.sessionId || row.sessionPath !== src) {
        throw new Error('The saved conversation does not match the agent’s session.')
      }
      if (existsSync(dest) || existsSync(companion(dest))) throw new Error('A conversation with this name is already there.')
      const hasFolder = existsSync(companion(src))
      // No awaits from here through commit or rollback.
      save(id, { state: 'moving', project: move.project, src, dest, companion: hasFolder,
        cwd: row.cwd, grant: row.permissionGrant, processCwd: facts.processState.cwd })
      moveSession(src, dest)
      place(facts, dest, move.to, move.to, move.permissionGrant)
      if (hasFolder && !statSync(companion(dest)).isDirectory()) throw new Error('The conversation folder is missing.')
      save(id, { state: 'moved', project: move.project }, { cwd: move.to, permissionGrant: move.permissionGrant })
    } catch (error) {
      const facts = store.get(id)
      if (facts.launchRecipe.move) fail(facts, error.message)
      return
    }
    follow(store.get(id))
    changed(before.fleetId)
  }

  function asleep(fleetId) {
    if (!waiting.has(fleetId)) return
    const id = store.resolve(fleetId)?.mintId
    if (id && !active.has(id)) return exclusive(id, () => settle(id)).catch(error => log.error(error.message))
  }

  return {
    asleep,
    reconnect() {
      for (const { fleetId, state } of store.projectMoves()) {
        if (state === 'waiting' || state === 'moving') {
          waiting.add(fleetId)
          void asleep(fleetId)
        }
        changed(fleetId)
      }
    },
    async wake(params) {
      const facts = store.resolve(params.mint_id || params.mintId || params.fleet_id || params.fleetId || params.name || params)
      if (!facts) return wake(params)
      return exclusive(facts.mintId, async () => {
        await settle(facts.mintId)
        return wake(params)
      })
    },
    cancel(fleetId, id) {
      const facts = store.resolve(fleetId)
      const move = facts?.launchRecipe?.move
      if (move?.state === 'waiting' && move.id === id) save(facts.mintId, null)
    },
    move({ mint_id: id, ...destination }) {
      return exclusive(id, async () => {
        const facts = store.get(id)
        const prior = facts.launchRecipe.move
        if (prior?.state === 'waiting' || prior?.state === 'moving' || facts.launchRecipe.cwd === destination.to) return
        save(id, { state: 'waiting', id: randomUUID(), ...destination })
        await settle(id)
      })
    },
  }
}
