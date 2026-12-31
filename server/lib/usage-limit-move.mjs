// Moving a usage-limited Claude agent to another account it can bill to.
//
// Older daemons do not attach a usage reading to the choices. Only those
// replies still need the roster inference during rollout.
import { RUNTIME_STATUS } from '../../shared/fleet-runtime-status.mjs'

export function recordAccountMove(store, id, account, timestamp = new Date().toISOString()) {
  return store.insertEventRecord({
    type: 'lifecycle', timestamp, from: id, to: id,
    text: `Moved to account ${account}`, unread: false,
  }, { notify: false })
}

// The local wake path runs without a server request. Only a verdict from
// the owning daemon may retire the previous account's refusal.
export async function recordLocalAccountMove(store, daemonKey, { agent_id: id, account, ts }) {
  if (!id || !daemonKey || !account || typeof account !== 'string') return false
  if (!Number.isFinite(Date.parse(ts)) || new Date(ts).toISOString() !== ts) return false
  const agent = await store.getAgent(id)
  if (!agent?.usage_limit || agent.route_daemon_key !== daemonKey || agent.usage_limit.at > ts) return false
  await recordAccountMove(store, id, account, ts)
  return true
}

// The agents whose limit is evidence about their account: limited, alive, and
// not hibernating. A hibernating agent's refusal is never followed by activity,
// so it would hold its account "limited" long after the limit reset.
export function limitEvidenceAgents(agents, excludeId) {
  return (agents || []).filter(agent => agent?.id !== excludeId
    && agent?.usage_limit && !agent.dead && !agent.human
    && agent.runtime_status?.status !== RUNTIME_STATUS.HIBERNATING)
}

// The accounts that limited agents are on now, read from each agent's owning
// daemon (`agent-accounts`). An agent whose daemon cannot answer, or that has
// no recorded account, says nothing about any account.
export async function limitedAccounts(agents, accountsFor) {
  const names = new Set()
  await Promise.all(agents.map(async agent => {
    try {
      const reply = await accountsFor(agent)
      if (reply?.ok !== false && reply?.current) names.add(reply.current)
    } catch { /* unanswered: no evidence */ }
  }))
  return names
}

// Keep configured order within each group. A warning leaves the decision
// with the person, including when all their accounts appear full.
export function usageLimitMoves({ agent, choices, limited = new Set() }) {
  if (!agent?.usage_limit || agent.dead || agent.human) return []
  if (choices?.ok === false || !choices?.accounts?.length || !choices.current) return []
  const other = row => !!row.ownerIds?.length && !row.ownerIds.includes(choices.forPerson)
  return choices.accounts.filter(choice => choice.name !== choices.current)
    .map(choice => 'limited' in choice ? choice : { ...choice, limited: limited.has(choice.name) })
    .sort((a, b) => Number(other(a)) - Number(other(b)))
}

// Older readers request one target. Keep the wire field while they roll over.
export function usageLimitMoveTarget(options) {
  return usageLimitMoves(options).find(row => row.available && !row.limited && !row.ownerIds?.length)?.name || null
}
