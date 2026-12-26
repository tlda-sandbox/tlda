import { evalExpr, parseFilter } from '../../shared/fleet-labels.mjs'

// The same limit chat() has by default. A timer to `awake` would wake everybody.
export const TIMER_MAX_RECIPIENTS = 5

/**
 * Who an address matches at this moment, by chat()'s rules. Unlike a chat, a
 * timer can be for whoever set it, and an address never means a dead agent.
 */
export function timerAddressLookup({ store, ownerId, ownerName }) {
  return async address => {
    const filterAst = parseFilter(address)
    // No filter at all matches everybody.
    if (!filterAst) return []
    let holders = await store.resolveChatRecipients(filterAst)
    // A single word that no living agent answers to comes back as the dead agent
    // that last had it for a name, by itself.
    if (holders.length === 1 && (await store.getAgent(holders[0]))?.dead) holders = []
    if (!holders.includes(ownerId) && evalExpr(filterAst, [ownerId, ownerName])) holders = [...holders, ownerId]
    return holders
  }
}

/**
 * Who a timer is from and for. A name or id is that one agent, settled now.
 * Anything else is an address, as in chat(): it is returned as `address` and
 * looked up again at every firing, so a standing timer to `on-call` follows the
 * label. `holdersOf(address)` gives the living agents an address matches.
 */
export async function resolveTimerParticipants({ agent, toAgent, findAgent, holdersOf, fallbackOwner }) {
  const from = (agent && (await findAgent?.(agent))?.id) || agent || fallbackOwner
  toAgent = toAgent?.trim()
  if (!toAgent || toAgent === 'me') return { from, to: from }
  const named = await findAgent?.(toAgent)
  if (named && !named.dead) return { from, to: named.id }
  const holders = await holdersOf(toAgent)
  if (holders.length > TIMER_MAX_RECIPIENTS) {
    return { from, error: `${JSON.stringify(toAgent)} reaches ${holders.length} agents; a timer can reach at most ${TIMER_MAX_RECIPIENTS}` }
  }
  if (holders.length) return { from, to: holders, address: toAgent }
  // A dead agent keeps its timers: it can be brought back.
  if (named) return { from, to: named.id }
  return { from, error: `No recipients matched: ${JSON.stringify(toAgent)}` }
}

/** The address a stored timer was set for, or null when it is for one agent. */
export function timerAddress(event) {
  if (event?.metadata?.to_address) return event.metadata.to_address
  // Timers set before addresses were kept have the words themselves as the
  // recipient.
  const to = event?.to || event?.recipients?.[0]
  return typeof to === 'string' && !to.startsWith('fleet:') ? to : null
}

export function timerDeliveryFailureResult({ state, eventId, error }) {
  const message = `timer ${state} delivery for event ${eventId} failed: ${error?.message || String(error)}`
  return { ok: false, error: message }
}

export function timerTerminalInputFailureResult({ state, eventId }) {
  if (eventId == null) return { ok: false, error: `timer ${state} requires event_id` }
  return { ok: false, error: `timer ${state} event ${eventId} not found` }
}
