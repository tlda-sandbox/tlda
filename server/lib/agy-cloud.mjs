import { randomUUID } from 'node:crypto'
import { DEFAULT_AGY_CLOUD_MODEL } from '../../shared/agy-cloud-model.mjs'
import { agyAccountProblem, cloudSessionFleetId, isAgyCloudSessionId } from '../../shared/cloud-session-identity.mjs'
import { NoDaemonError } from './spawn-launch-rpc.mjs'

const reasons = new Set([
  'launcher-disabled', 'invalid-launch-request', 'project-not-approved', 'workspace-start-in-progress',
  'account-signed-out', 'account-mismatch', 'account-unverified',
  'provider-project-mismatch', 'provider-project-unverified',
  'provider-conversation-mismatch', 'provider-release-unverified', 'provider-exited-before-confirmation',
  'provider-turn-unconfirmed', 'conversation-busy', 'client-spawn-failed', 'launcher-failed',
])

// The launcher allows a new launch ten minutes and a resume four
// (daemon/agy-cloud-start.mjs), plus the account check and a clean exit.
// Whatever waits on the launcher has to outlast it.
const NEW_LAUNCH_TIMEOUT_MS = 660_000
const RESUME_TIMEOUT_MS = 300_000
// awaitLogin waits five more minutes after this before it gives up.
const LOGIN_DEADLINE_MS = 420_000

// The two coasts change their clocks at different instants. Find the next
// Pacific midnight first, then show that instant on the Eastern clock.
function dailyLimitReason(refusedAt) {
  const hour = 3_600_000
  const pacific = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', hourCycle: 'h23' })
  let reset = (Math.floor(refusedAt / hour) + 1) * hour
  while (pacific.format(reset) !== '00') reset += hour
  const eastern = { timeZone: 'America/New_York' }
  const time = new Date(reset).toLocaleTimeString('en-US', { ...eastern, hour: 'numeric', timeZoneName: 'short' }).replace(' AM', ' a.m.')
  const date = new Date(reset).toLocaleDateString('en-US', { ...eastern, month: 'long', day: 'numeric' })
  return `Google's daily limit, back at ${time} on ${date} (midnight Pacific). Remote environment time is used up.`
}

// Only offer a picker when the deployment identifies a single named AGY
// machine. A connection is observable here. Login is verified at start.
export function agyCloudAvailability(machines, daemonConnections) {
  const named = Object.entries(machines).filter(([, entry]) => entry.provider === 'agy' && entry.launch?.accounts)
  if (named.length !== 1) return { machine: null, defaultAccount: null, accounts: [] }
  const [machine, { launch }] = named[0]
  const accounts = Object.entries(launch.accounts).map(([name, route]) => {
    const problem = agyAccountProblem(route)
    if (problem) return { name, available: false, reason: `Account ${problem}` }
    if (daemonConnections.get(route.daemonKey)?.readyState !== 1) return { name, available: false, reason: 'Launcher disconnected' }
    return { name, available: true }
  })
  return { machine, defaultAccount: launch.defaultAccount, accounts }
}

// The launcher starts a process. Its fixed prompt gets the work through Fleet.
// Never forward caller options, mail, credentials or raw terminal output.
export function agyProcessStart(send, onWorking) {
  return async ({ daemonKey, projectId, workspaceId, conversationId, model, account, onlyIfIdle }, requestId) => {
    const params = { projectId, workspaceId, ...(conversationId && { conversationId }),
      ...(model !== undefined && { model }), ...(account !== undefined && { account }), ...(onlyIfIdle && { onlyIfIdle }) }
    let result
    try {
      result = await send(daemonKey, 'agy-cloud-start', params, { requestId,
        timeoutMs: conversationId ? RESUME_TIMEOUT_MS : NEW_LAUNCH_TIMEOUT_MS })
    } catch (error) {
      // A disconnect rejects an already sent RPC with the same NO_DAEMON
      // code. Only the sender's preflight throws the actual NoDaemonError.
      if (error instanceof NoDaemonError) return { state: 'refused', code: 'launcher-offline', reason: `No AGY launcher connected on ${daemonKey}` }
      return { state: 'unknown', reason: `No confirmed AGY start result from ${daemonKey}. No retry.` }
    }
    const detail = reasons.has(result?.reason) ? ` (${result.reason})` : ''
    if (result?.state === 'refused' && result.reason === 'daily-limit') {
      const at = Date.parse(result.refusedAt)
      if (!Number.isFinite(at)) return { state: 'unknown', reason: 'AGY did not confirm the refusal time.' }
      return { state: 'refused', code: result.reason, reason: dailyLimitReason(at) }
    }
    if (result?.state === 'refused' && result.reason === 'conversation-busy') {
      // Older launchers and blocked conversations can both report busy
      // without proving work. A refusal never acknowledges a new turn.
      if (conversationId && result.conversationId === conversationId &&
          (result.providerState === 'working' || result.providerState === 'tool_use')) {
        onWorking?.(cloudSessionFleetId(workspaceId, 'agy'), { workspaceId, conversationId })
      }
      return { state: 'refused', code: result.reason, reason: `AGY launcher on ${daemonKey} saw a busy conversation (conversation-busy). No inbox prompt was submitted.` }
    }
    if (result?.state === 'refused') return { state: 'refused', ...(detail && { code: result.reason }), reason: `AGY launcher on ${daemonKey} refused the start${detail}` }
    if (result?.state !== 'started' || result.verified !== true || result.projectId !== projectId ||
        (account !== undefined && result.account !== account) ||
        !isAgyCloudSessionId(result.conversationId) || result.conversationId !== result.conversationId.toLowerCase() ||
        result.conversationId === workspaceId || result.conversationId === projectId ||
        (conversationId && result.conversationId !== conversationId)) {
      return { state: 'unknown', reason: `AGY launcher on ${daemonKey} did not verify the exact conversation and project${account ? ' for the selected account' : ''}${detail}. No retry.` }
    }
    return { state: 'started', conversationId: result.conversationId }
  }
}

// A cold workspace can take longer than the MCP request. Use the same
// pending mailbox and actual login observation as a local mint. Neither
// proof alone (provider start or Fleet login) makes a resumable worker.
export function createAgyCloudLaunch({ cloudJoin, fleetStore, start, mailboxes, spawns, report, failShell, notify, log = console.warn }) {
  return async ({ machine, name, model, launchedBy, operationId, launch }) => {
    const workspaceId = randomUUID()
    const agentId = cloudSessionFleetId(workspaceId, 'agy')
    const { daemonKey, projectId, account } = launch
    // Pin the model for named launches even when the caller used the default.
    if (account && model === undefined) model = DEFAULT_AGY_CLOUD_MODEL
    try {
      await cloudJoin.claim(agentId, workspaceId, machine, { name, model, launchedBy, operationId, daemonKey, projectId, account })
    } catch (error) {
      // Keep the specific Fleet conflict without the private IDs passed to claim.
      const reason = error.message.replaceAll(workspaceId, '[workspace]').replaceAll(projectId, '[project]')
      throw new Error(`refused: AGY reservation failed for ${name}: ${reason}`)
    }
    // The launcher's answer, or its time-out, comes before the mailbox gives up.
    const mailbox = mailboxes.start({ kind: 'spawn', ownerId: launchedBy, timeoutMs: NEW_LAUNCH_TIMEOUT_MS + 30_000,
      meta: { name, agentId, machineId: daemonKey, cloudProvider: 'agy', ...(account && { account }) } })
    const login = spawns.awaitLogin({ id: agentId, name, deadlineMs: LOGIN_DEADLINE_MS })
    function settle(status, reason) {
      const detail = { agentId, label: name, ...(reason ? { reason } : {}) }
      const entry = status === 'completed' ? mailboxes.complete(mailbox.id, detail)
        : status === 'failed' ? mailboxes.fail(mailbox.id, reason, detail)
          : mailboxes.indeterminate(mailbox.id, reason, detail)
      if (entry) report(entry, status, detail)
    }
    async function finish() {
      const result = await start({ daemonKey, projectId, workspaceId, model, account }, randomUUID())
      if (result.state === 'refused') {
        await failShell(agentId, 'agy-start-refused', { cause: result.reason })
        settle('failed', result.reason)
        return
      }
      if (result.state !== 'started') throw new Error(result.reason)
      if (!(await login).ok) throw new Error(`No matching Fleet login for ${agentId} on ${machine}`)
      await fleetStore.bindAgyConversation({ agentId, workspaceId, machine, operationId, conversationId: result.conversationId })
      settle('completed')
      // The first turn only logs in, so a job sent before the reservation had
      // a route starts here. A normal concurrent wake contends for the same
      // unread event's dispatch claim.
      void catchUp().catch(error => log(`[agy] ${agentId} joined but its inbox check failed: ${error.message}`))
    }
    async function catchUp() {
      const [pending] = await fleetStore.getInboxDeliveriesLimited(agentId, 1, 1, { view: 'recent' })
      if (!pending) return
      const outcome = await notify(agentId, { sourceEventId: pending.id })
      if (!outcome.ok && await fleetStore.isUnreadPending(pending.id, agentId)) {
        const reason = `AGY joined but the pending notification failed: ${outcome.reason}`
        await fleetStore.recordUndeliveredRecipients(pending.id, { [agentId]: { delivery: 'accepted', reason } })
        log(`[agy] ${agentId} event ${pending.id}: ${reason}`)
      }
    }
    void finish().catch(error => {
      spawns.failPending(agentId, 'launch-failed')
      settle('indeterminate', error.message)
    })
    return { pending: true, status: 'pending', mailbox_id: mailbox.id, agent_id: agentId, name, launched_by: launchedBy,
      model: model ?? DEFAULT_AGY_CLOUD_MODEL, ...(account && { account }) }
  }
}
