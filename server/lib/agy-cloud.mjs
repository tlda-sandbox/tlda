import { randomUUID } from 'node:crypto'
import { startWsRequest } from '../../shared/fleet-transport.mjs'
import { defaultMailboxId } from '../../shared/mailbox-librarian.ts'
import { LATE_LOGIN_TTL_MS } from '../../shared/spawn-librarian.ts'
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
  return async ({ daemonKey, projectId, workspaceId, conversationId, model, account, onlyIfIdle }, requestId, receiptSaved) => {
    const params = { projectId, workspaceId, ...(conversationId && { conversationId }),
      ...(model !== undefined && { model }), ...(account !== undefined && { account }), ...(onlyIfIdle && { onlyIfIdle }) }
    let result
    try {
      result = await send(daemonKey, 'agy-cloud-start', params, { requestId, ...(receiptSaved && { receiptSaved }),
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
export function createAgyCloudLaunch({ cloudJoin, fleetStore, start, mailboxes, spawns, report, failShell, notify,
  changed = () => {}, waitForLauncher, log = console.warn }) {
  async function launchAgy({ machine, name, model, launchedBy, operationId, launch }) {
    const workspaceId = randomUUID()
    const agentId = cloudSessionFleetId(workspaceId, 'agy')
    const { daemonKey, projectId, account } = launch
    const pending = { requestId: randomUUID(), mailboxId: defaultMailboxId(), startedAt: Date.now(), name, launchedBy }
    // Pin the model for named launches even when the caller used the default.
    if (account && model === undefined) model = DEFAULT_AGY_CLOUD_MODEL
    try {
      await cloudJoin.claim(agentId, workspaceId, machine, { name, model, launchedBy, operationId, daemonKey, projectId, account, pending })
    } catch (error) {
      // Keep the specific Fleet conflict without the private IDs passed to claim.
      const reason = error.message.replaceAll(workspaceId, '[workspace]').replaceAll(projectId, '[project]')
      throw new Error(`refused: AGY reservation failed for ${name}: ${reason}`)
    }
    watch(agentId, { daemonKey, projectId, workspaceId, machine, operationId, model, account, pending })
    return { pending: true, status: 'pending', mailbox_id: pending.mailboxId, agent_id: agentId, name, launched_by: launchedBy,
      model: model ?? DEFAULT_AGY_CLOUD_MODEL, ...(account && { account }) }
  }

  // Reinstall only the receive side, before the broker can deliver a reply.
  // The request id, mailbox and both deadlines belong to the original start.
  launchAgy.restore = async (pendingRpcs, machines) => {
    for (const { agentId, launch } of await fleetStore.getPendingAgyStarts()) {
      const { daemonKey, machine, projectId, account, pending } = launch
      const config = machines[machine]
      const route = account ? config?.launch?.accounts?.[account] : config?.launch
      const elapsed = Date.now() - pending.startedAt
      let problem
      if (config?.provider !== 'agy' || route?.daemonKey !== daemonKey || route.projectId !== projectId || agyAccountProblem(route)) {
        problem = `AGY launcher or account changed for ${agentId} on ${machine}`
      } else if (elapsed < 0 || !Number.isFinite(elapsed) || elapsed >= LOGIN_DEADLINE_MS + LATE_LOGIN_TTL_MS ||
          (!pending.verifiedConversationId && elapsed >= NEW_LAUNCH_TIMEOUT_MS)) {
        problem = `AGY start deadline passed for ${agentId} on ${machine} during server restart`
      }
      const receive = agyProcessStart((_key, op, _params, { requestId, timeoutMs, receiptSaved }) => {
        const [machine_id, env_name] = daemonKey.split(':')
        const reply = startWsRequest({ pending: pendingRpcs, id: requestId, type: `rpc:${op}`,
          deadlineMs: timeoutMs - elapsed, send: () => true }) // Already sent. Never issue a second launch.
        Object.assign(pendingRpcs.get(requestId), { machine_id, env_name, receiptSaved })
        return reply
      })
      watch(agentId, launch, { receive, problem })
    }
  }

  function watch(agentId, launch, restored) {
    const { machine, workspaceId, operationId, daemonKey, projectId, model, account, pending } = launch
    const { name, launchedBy, requestId, mailboxId, startedAt, verifiedConversationId } = pending
    const mailbox = mailboxes.start({ kind: 'spawn', ownerId: launchedBy, id: mailboxId, startedAt, timeoutMs: NEW_LAUNCH_TIMEOUT_MS + 30_000,
      meta: { name, agentId, machineId: daemonKey, cloudProvider: 'agy', ...(account && { account }) } })
    const login = pending.login ? { ok: true } : spawns.awaitLogin({ id: agentId, name, startedAt, deadlineMs: LOGIN_DEADLINE_MS })
    // The broker may acknowledge the reply once the launcher proof is on
    // disk. Waiting for login here would hold up unrelated daemon traffic.
    const saved = Promise.withResolvers()
    function settle(status, reason) {
      const detail = { agentId, label: name, ...(reason ? { reason } : {}) }
      const entry = status === 'completed' ? mailboxes.complete(mailbox.id, detail)
        : status === 'failed' ? mailboxes.fail(mailbox.id, reason, detail)
          : mailboxes.indeterminate(mailbox.id, reason, detail)
      if (entry) report(entry, status, detail)
      changed(agentId)
    }
    async function finish() {
      if (restored?.problem) throw new Error(restored.problem)
      const request = restored?.receive ?? start
      const result = verifiedConversationId ? { state: 'started', conversationId: verifiedConversationId }
        : await request({ daemonKey, projectId, workspaceId, model, account }, requestId, saved.promise)
      if (result.state === 'refused') {
        await fleetStore.recordAgyStartResult({ agentId, requestId })
        saved.resolve()
        await failShell(agentId, 'agy-start-refused', { cause: result.reason })
        settle('failed', result.reason)
        return
      }
      if (result.state !== 'started') throw new Error(result.reason)
      if (!verifiedConversationId && !await fleetStore.recordAgyStartResult({ agentId, requestId, conversationId: result.conversationId })) {
        throw new Error(`No matching AGY start for ${agentId} on ${machine}`)
      }
      saved.resolve()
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
      if (restored) await waitForLauncher?.(daemonKey)
      const outcome = await notify(agentId, { sourceEventId: pending.id })
      if (!outcome.ok && await fleetStore.isUnreadPending(pending.id, agentId)) {
        const reason = `AGY joined but the pending notification failed: ${outcome.reason}`
        await fleetStore.recordUndeliveredRecipients(pending.id, { [agentId]: { delivery: 'accepted', reason } })
        log(`[agy] ${agentId} event ${pending.id}: ${reason}`)
      }
    }
    void finish().catch(async error => {
      spawns.failPending(agentId, 'launch-failed')
      try { await fleetStore.recordAgyStartResult({ agentId, requestId }) }
      catch (e) { log(`[agy] could not close start for ${agentId}: ${e.message}`) }
      settle('indeterminate', error.message)
    }).finally(saved.resolve)
  }
  return launchAgy
}
