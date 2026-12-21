import { createClaudeCloudDispatcher, newestUnreadEvent } from './claude-cloud-dispatch.mjs'
import { isAgyCloudSessionId, isCloudSessionId, matchesAgyLaunchRoute } from '../../shared/cloud-session-identity.mjs'

// Claude cloud agents that joined as ordinary agents. Their daemon route names a
// configured cloud machine and their row carries the session they joined from.
// No daemon process exists to start one, so waking it queues a turn into that
// session under the account's own login — the same supported call a hosted
// Claude binding uses — rather than reporting a symptom nobody will act on.
export function createCloudMachineWake({ machines = {}, fleetStore, queueCli, startAgy }) {
  // Null when the agent's route is not a configured Claude cloud machine. A
  // Claude cloud route without a joined session still answers, so its wake
  // fails by name. Muse cloud workers receive notices over /nats via their
  // in-VM listener rather than server-side CLI turn queuing.
  async function route(agentId) {
    const daemonRoute = await fleetStore.getAgentDaemonRoute(agentId)
    const machine = typeof daemonRoute?.daemon_key === 'string' ? daemonRoute.daemon_key.split(':')[0] : null
    if (!machine || !Object.hasOwn(machines, machine)) return null
    if (machines[machine].provider === 'agy') {
      const configured = machines[machine].launch
      const metadata = (await fleetStore.getAgent(agentId))?.metadata
      const launch = metadata?.agy_launch
      // Independent web starts do not have a trusted launcher association.
      if (!launch) return null
      const problem = !configured || !startAgy ? `AGY launch disabled for ${machine}`
        : launch.daemonKey !== configured.daemonKey || launch.projectId !== configured.projectId ||
          !matchesAgyLaunchRoute(metadata, daemonRoute.daemon_key)
          ? `AGY launch association changed for ${agentId}`
          : !isAgyCloudSessionId(launch.conversationId)
            ? `No verified AGY conversation for ${agentId}` : null
      return { machine, launch, problem, channel: 'agy-cloud-cli' }
    }
    if ((machines[machine]?.provider || 'claude') !== 'claude') return null
    const metadata = (await fleetStore.getAgent(agentId))?.metadata || {}
    // The route is whatever the agent last logged in with; the account is only
    // the one its row joined under. A mismatch is reported, never followed.
    const problem = !isCloudSessionId(metadata.cloud_session_id) ? `agent routed to cloud machine ${machine} carries no joined cloud session`
      : metadata.cloud_machine !== machine ? `agent routed to cloud machine ${machine} joined under ${JSON.stringify(metadata.cloud_machine ?? null)}`
        : null
    return { machine, accountContext: machines[machine].accountContext, sessionId: problem ? null : metadata.cloud_session_id, problem }
  }

  async function notify(agentId, source = {}) {
    const target = await route(agentId)
    if (!target) return { ok: false, delivered: false, reason: 'not-a-cloud-machine-agent' }
    const channel = target.channel || 'claude-cloud-cli'
    if (target.problem) return { ok: false, delivered: false, channel, reason: target.problem }
    const eventId = await newestUnreadEvent(fleetStore, agentId, source)
    if (!eventId) return { ok: false, delivered: false, channel, reason: 'no-unread-event' }
    let dispatch
    try {
      if (target.launch) {
        const key = { recipientId: agentId, eventId }
        const claim = await fleetStore.claimHostedDispatch({ ...key, routeKey: `agy:${target.launch.workspaceId}`,
          mode: 'cli', agyLaunch: target.launch, timerFiring: source.timerFiring })
        if (!claim.claimed) dispatch = { ...claim.dispatch, duplicate: true }
        else {
          const result = await startAgy(target.launch, claim.dispatch.id)
          dispatch = await fleetStore.finishHostedDispatch({ ...key, dispatchId: claim.dispatch.id,
            result: result.state === 'started' ? { state: 'started' } : result })
        }
      } else {
        dispatch = await createClaudeCloudDispatcher({ fleetStore, queueCli,
          bindings: [{ recipientId: agentId, mode: 'cli', sessionId: target.sessionId, accountContext: target.accountContext }] }).notify(agentId, eventId)
      }
    } catch (error) { return { ok: false, delivered: false, channel, reason: error.message } }
    return { ok: dispatch.state === (target.launch ? 'started' : 'queued'), delivered: false, channel, status: dispatch.state, reason: dispatch.reason || null, dispatch }
  }

  return { route, notify }
}
