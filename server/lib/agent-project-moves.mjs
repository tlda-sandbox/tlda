// Moving agents to other projects, for as long as each one takes. An agent
// moves when it next finishes what it's doing, which can be hours after somebody
// asked, with their page long closed. So what was asked is kept on the agent's
// own record, where every page sees it, and a server that restarts carries on.
//
// metadata.project_move is empty, or one of
//   { state: 'waiting', project, title, by, asked_at, reason, envelope? }
//   { state: 'failed', project, title, by, back, error }   until somebody has seen it
// `back` is where the agent is again, or null when it isn't running anywhere.

import { createFleetOperationEnvelope } from '../../shared/fleet-operation-transport.mjs'

const EVERY_MS = 3000
const LATER_EVERY_MS = 15_000
const SOON_MS = 5 * 60_000

/**
 * `attempt(agent, move)` asks the agent's machine once: `{ held, reason }` when
 * it can't be now, with nothing changed, or how the move went. `setMove(id,
 * move)` writes the record and shows it. `arrived(agent, move, result)` runs
 * once it has moved.
 */
export function createAgentProjectMoves({ getAgent, setMove, attempt, arrived, log = console, everyMs = EVERY_MS }) {
  const waits = new Map()

  const next = (id, wait) => {
    wait.timer = setTimeout(() => { void go(id, wait) }, Date.now() - wait.since < SOON_MS ? everyMs : LATER_EVERY_MS)
    wait.timer.unref()
  }
  const go = (id, wait) => {
    wait.trying = once(id, wait)
      .catch(error => { log.warn(`[agent-move] ${id}: ${error.message}`); return false })
      .then(over => {
        wait.trying = null
        if (over) waits.delete(id)
        else if (waits.get(id) === wait) next(id, wait)
        return over
      })
    return wait.trying
  }

  // Answers whether the wait is over.
  async function once(id, wait) {
    const agent = await getAgent(id)
    const move = agent?.metadata?.project_move
    if (move?.state !== 'waiting') return true
    if (agent.dead) { await setMove(id, null); return true }
    // Persist the exact RPC identity before sending. Until the machine has
    // positively said it held off, a restart must join the same attempt.
    const result = await attempt(agent, move, async (destination, parentOperationId) => {
      if (move.envelope) return move.envelope
      const envelope = createFleetOperationEnvelope({
        name: 'server-daemon', operation: 'move-agent-project', mode: 'durable', sender: 'server', destination, parentOperationId,
      })
      await setMove(id, { ...move, envelope }, false)
      return envelope
    })
    if (result.held) {
      if (result.started) return false
      const reason = result.reason || null
      if (waits.get(id) === wait) await setMove(id, { ...move, envelope: null, reason }, reason !== move.reason || !!move.envelope)
      return false
    }
    if (result.ok) {
      try { await arrived(agent, move, result) } finally { await setMove(id, null) }
    } else {
      const { project, title, by } = move
      await setMove(id, { state: 'failed', project, title, by, back: result.back || null, error: result.error || 'its machine gave no reason' })
    }
    return true
  }

  return {
    /** Asks for a move, and answers after the first try. It goes ahead without whoever asked. */
    async ask(id, { project, title, by, principal }) {
      const agent = await getAgent(id)
      const waiting = agent?.metadata?.project_move
      if (waits.has(id) || waiting?.state === 'waiting') throw new Error(`${agent.friendly_name || id} is already moving to ${waiting?.title || 'another project'}`)
      const wait = { since: Date.now() }
      waits.set(id, wait)
      try {
        await setMove(id, { state: 'waiting', project, title, by, principal, asked_at: new Date(wait.since).toISOString(), reason: null })
      } catch (error) { waits.delete(id); throw error }
      await go(id, wait)
    },

    /** Stops a move that hasn't begun, or puts away one that failed. Answers false when it was too late. */
    async clear(id) {
      const move = (await getAgent(id))?.metadata?.project_move
      const wait = waits.get(id)
      if (move?.envelope || wait?.trying || (wait && !move?.reason)) return false
      if (wait) {
        clearTimeout(wait.timer)
        waits.delete(id)
      }
      await setMove(id, null)
      return true
    },

    /** After a restart, the agents that were waiting still are. */
    resume(agents) {
      for (const { id, metadata } of agents) {
        if (metadata?.project_move?.state !== 'waiting' || waits.has(id)) continue
        const wait = { since: Date.now() }
        waits.set(id, wait)
        next(id, wait)
      }
    },
  }
}
