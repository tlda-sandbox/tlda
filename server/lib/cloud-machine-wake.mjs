import { createAgyFollowUp, FOLLOW_UP_LIMIT_MS } from './agy-follow-up.mjs'
import { createClaudeCloudDispatcher, newestUnreadEvent } from './claude-cloud-dispatch.mjs'
import { agyAccountProblem, isAgyCloudSessionId, isCloudSessionId, matchesAgyLaunchRoute } from '../../shared/cloud-session-identity.mjs'

export async function dispatchOffBrokerWakes(wakes, requestWake) {
  const failures = new Map()
  // An AGY resume can take minutes. Only attempts for the same workspace
  // share that wait. All other transports retain their previous ordering.
  const groups = Map.groupBy(wakes, wake => wake.agyWorkspace)
  await Promise.all(Array.from(groups.values(), async group => {
    for (const wake of group) {
      const result = await requestWake(wake.to, wake.text, wake.asker, wake.traceId, wake.source)
      if (!result || result.ok === true || result.skipped) continue
      failures.set(wake.to, {
        delivery: 'accepted',
        reason: `notification not delivered: ${result.reason || result.status || 'the hosted route refused it'}`,
      })
    }
  }))
  return failures
}

// A pre-account launch can resume under a named configuration only by its
// original daemon and project. The default applies exclusively to new starts.
function agyResumeRoute(configured, launch) {
  const matches = route => route && route.daemonKey === launch.daemonKey && route.projectId === launch.projectId
  if (!configured.accounts) return launch.account === undefined && matches(configured) ? launch : null
  const routes = Object.entries(configured.accounts).filter(([, route]) => matches(route))
  if (routes.length !== 1) return null
  const [account] = routes[0]
  if (launch.account !== undefined && launch.account !== account) return null
  return { ...launch, account }
}

// Claude cloud agents that joined as ordinary agents. Their daemon route names a
// configured cloud machine and their row carries the session they joined from.
// No daemon process exists to start one, so waking it queues a turn into that
// session under the account's own login — the same supported call a hosted
// Claude binding uses — rather than reporting a symptom nobody will act on.
export function createCloudMachineWake({ machines = {}, fleetStore, queueCli, startAgy, tell, setTimer }) {
  // Without someone to tell, a wake is one attempt.
  const follow = startAgy && tell ? createAgyFollowUp({ route, fleetStore, startAgy, tell, setTimer }) : null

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
      const resume = configured && agyResumeRoute(configured, launch)
      const blocked = problem => ({ machine, launch, resume: null, problem, channel: 'agy-cloud-cli' })
      if (!configured || !startAgy) return blocked(`AGY launch disabled for ${machine}`)
      if (!resume || !matchesAgyLaunchRoute(metadata, daemonRoute.daemon_key)) return blocked(`AGY launch association changed for ${agentId}`)
      const problem = resume.account && agyAccountProblem(configured.accounts[resume.account])
      if (problem) return blocked(`AGY account ${resume.account} is ${problem}`)
      if (!isAgyCloudSessionId(launch.conversationId)) return blocked(`No verified AGY conversation for ${agentId}`)
      return { machine, launch, resume, problem: null, channel: 'agy-cloud-cli' }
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

  async function notify(agentId, source = {}, { retryUnsent = false } = {}) {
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
          mode: 'cli', agyLaunch: target.launch, timerFiring: source.timerFiring, retryUnsent })
        if (!claim.claimed) dispatch = { ...claim.dispatch, duplicate: true }
        else {
          // Claim against the unmodified stored launch, including for a
          // legacy worker whose RPC must now verify a named account.
          // A follow-up may already have reached the conversation since the
          // stored refusal, so a retry must see the conversation idle.
          const resume = claim.retrying ? { ...target.resume, onlyIfIdle: true } : target.resume
          const result = await startAgy(resume, claim.dispatch.id)
          dispatch = await fleetStore.finishHostedDispatch({ ...key, dispatchId: claim.dispatch.id,
            result: result.state === 'started' ? { state: 'started' } : result })
          follow?.(agentId, eventId, dispatch)
        }
      } else {
        dispatch = await createClaudeCloudDispatcher({ fleetStore, queueCli,
          bindings: [{ recipientId: agentId, mode: 'cli', sessionId: target.sessionId, accountContext: target.accountContext }] }).notify(agentId, eventId, { timerFiring: source.timerFiring })
      }
    } catch (error) { return { ok: false, delivered: false, channel, reason: error.message } }
    return { ok: dispatch.state === (target.launch ? 'started' : 'queued'), delivered: false, channel, status: dispatch.state, reason: dispatch.reason || null, dispatch }
  }

  // Following is in memory. After a restart, take up mail first tried recently.
  async function resumeFollowing() {
    if (!follow) return
    for (const agent of await fleetStore.getAliveAgents('resumeFollowing')) {
      if (!agent.metadata?.agy_launch?.conversationId) continue
      const [pending] = await fleetStore.getInboxDeliveriesLimited(agent.id, 1, 1, { view: 'recent' })
      const tried = pending && (await fleetStore.getEventById(pending.id))?.metadata?.hosted_dispatch?.[agent.id]
      const at = Date.parse(tried?.createdAt)
      if (Date.now() - at < FOLLOW_UP_LIMIT_MS) follow(agent.id, pending.id, tried, at)
    }
  }

  return { route, notify, resumeFollowing }
}
