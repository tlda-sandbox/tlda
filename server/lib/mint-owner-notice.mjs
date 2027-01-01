// A mint still starting reports its progress to whoever minted. An agent hears
// it in chat. A person who minted from the app watches it on the mint's card,
// which polls the spawn mailbox while the page is open, so a chat copy only put
// progress in their inbox.
//
// Progress only. The card is transient page state, so an outcome -- a launch
// that failed -- still goes to chat for everyone: a reload or another device
// would otherwise leave no record of it.
export function createMintProgressNotice({ getAgent, chat }) {
  return async function chatMintProgress(entry, text, metadata) {
    const owner = await getAgent(entry.ownerId)
    if (owner?.human) return null
    return chat('fleet:tlda', entry.ownerId, text, metadata)
  }
}

// The mailbox and its reservation identify one mint, even if two agents
// were requested with the same name and directory. null means it resumed.
export function recordMintPressure(entry, daemonKey, message, spawnLibrarian) {
  if (entry?.kind !== 'spawn' || !['pending', 'expired'].includes(entry.status)) return
  const { meta } = entry
  if (entry.id !== message.mailbox_id || !daemonKey || meta.daemonKey !== daemonKey ||
    !meta.agentId || meta.agentId !== message.agent_id || meta.launchHold === null) return
  if (message.level === null) {
    meta.launchHold = null
    spawnLibrarian.setLaunchHeld(meta.agentId, false)
    return
  }
  const at = Date.parse(message.observed_at)
  if (!Number.isSafeInteger(message.level) || message.level < 2 || !Number.isFinite(at)) return
  const first = !meta.launchHold
  meta.launchHold = `High memory pressure on ${meta.machineId} (level ${message.level} at ${new Date(at).toISOString()}). The agent hasn't started. The launch is queued until pressure drops. Another request can start a duplicate.`
  if (!first) return
  spawnLibrarian.setLaunchHeld(meta.agentId, true)
  return meta.launchHold
}
