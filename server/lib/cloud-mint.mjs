import { agyCloudModel } from '../../shared/agy-cloud-model.mjs'
import { isWebChatModel } from '../../shared/web-chat.mjs'
import { resolveCloudMachine } from '../../shared/cloud-session-identity.mjs'

// Whatever the job is, it waits in the agent's inbox as a tracked task.
export const cloudFirstTurn = name => `You are "${name}", an agent started from tlda. Log in with the tlda MCP server, then call inbox(): your job is there as a task. Read the repository's AGENTS.md before you work in it. If the inbox is empty, end your turn; a message will wake you.`

// The last launch check (cloud-launch-watch.mjs) is ten minutes in.
const LOGIN_DEADLINE_MS = 630_000

// A mint on a cloud machine: what a daemon mint does (a name that rotates when
// taken, a project label, a task attached before the agent joins, a mailbox),
// around the one launch path. The session's agent id is only known once its
// routine has fired, so the task attaches right after; the session itself takes
// tens of seconds to start and log in.
export function createCloudMint({ machines = {}, launch, fleetStore, performDelegate, mailboxes, spawns, report, watch, startWebChat }) {
  return async ({ machine: target, name, account, model, effort, prompt, project, delegate, launchedBy, operationId }) => {
    if (isWebChatModel(model)) return webChat({ target, name, account, model, effort, project, delegate, launchedBy })
    let agyModel = null
    try { agyModel = agyCloudModel(model, effort) } catch (error) { throw new Error(`refused: ${error.message}`) }
    const machine = resolveCloudMachine(machines, target, agyModel) || target
    const agy = machines[machine]?.provider === 'agy'
    if (!agy && account !== undefined) throw new Error('refused: a Claude cloud agent runs on the account of its machine; a seat cannot be chosen')
    if (!agy && effort) throw new Error(`refused: a Claude cloud agent's effort cannot be chosen (${JSON.stringify(effort)})`)
    // cloud_launch writes its own first turn, which may use the name it asked
    // for: that name is had or refused. A mint's name rotates.
    const assigned = prompt == null ? await fleetStore.allocateFreshFriendlyName(name) : name
    // Gemini's launcher reserves the agent before its workspace starts, and its
    // own mailbox and login follow the launch (agy-cloud.mjs).
    const launched = await launch(agy
      ? { machine: account === undefined ? machine : { name: machine, account }, name: assigned, model: agyModel ?? model, launchedBy, operationId }
      : { machine, name: assigned, model, prompt: prompt ?? cloudFirstTurn(assigned), launchedBy, operationId })
    const agentId = launched.agent_id
    const mailboxId = agy ? launched.mailbox_id : follow({ machine, launched, assigned, launchedBy })
    if (project) {
      await fleetStore.updateAgentMeta(agentId, { project })
      await fleetStore.mutateAgentLabels(agentId, 'add', `project:${project}`, { actorId: launchedBy })
    }
    let task = {}
    if (delegate) {
      const outcome = await performDelegate({ ...delegate, from: launchedBy, agent: agentId, allow_pending_agent: true })
      // The session exists and cannot be taken back, so say what is running.
      if (outcome.error) throw new Error(`registration-incomplete: ${assigned} (${agentId}) is ${agy ? 'starting' : `running in ${launched.session_url}`}, but its task was refused: ${outcome.error}. Delegate to ${assigned}; do not start another`)
      task = { task_id: outcome.reply.task_id, delegate_event_id: outcome.reply.delegate_event_id }
    }
    return { ...launched, status: 'pending', requested_name: name, assigned_name: assigned, machine, mailbox_id: mailboxId, ...task }
  }

  // A chat on the web has no box and no launch to watch: the agent is there at
  // once, and its first mail sends the email that starts it.
  async function webChat({ target, name, account, model, effort, project, delegate, launchedBy }) {
    if (!startWebChat) throw new Error(`refused: this server has no connector for ${model}`)
    if (target !== 'cloud') throw new Error(`refused: ${model} starts on "cloud", not on ${target}`)
    if (account !== undefined || effort) throw new Error(`refused: ${model} takes no ${effort ? 'effort' : 'seat'}; that is set in the chat's own account`)
    const assigned = await fleetStore.allocateFreshFriendlyName(name)
    const started = await startWebChat({ model, name: assigned, launchedBy })
    const agentId = started.agent_id
    if (project) {
      await fleetStore.updateAgentMeta(agentId, { project })
      await fleetStore.mutateAgentLabels(agentId, 'add', `project:${project}`, { actorId: launchedBy })
    }
    let task = {}
    if (delegate) {
      const outcome = await performDelegate({ ...delegate, from: launchedBy, agent: agentId })
      if (outcome.error) throw new Error(`registration-incomplete: ${assigned} (${agentId}) was made, but its task was refused: ${outcome.error}. Delegate to ${assigned}; do not start another`)
      task = { task_id: outcome.reply.task_id, delegate_event_id: outcome.reply.delegate_event_id }
      // Sends the email now. If this fails, the next look for unread mail sends it.
      Promise.resolve(outcome.finish?.()).catch(error => console.warn(`[cloud-mint] telling ${agentId} of its task failed: ${error?.message || error}`))
    }
    return { ...started, status: 'completed', requested_name: name, assigned_name: assigned, machine: target, ...task }
  }

  // A Claude session's login settles its mailbox; the watch reports a failed one.
  function follow({ machine, launched, assigned, launchedBy }) {
    const agentId = launched.agent_id
    watch({ machine, session: launched.session_id, agentId, name: assigned, launchedBy, sessionUrl: launched.session_url })
    const mailbox = mailboxes.start({ kind: 'spawn', ownerId: launchedBy, timeoutMs: LOGIN_DEADLINE_MS, meta: { name: assigned, agentId, machineId: machine } })
    void Promise.resolve(spawns.awaitLogin({ id: agentId, name: assigned, deadlineMs: LOGIN_DEADLINE_MS })).then(login => {
      const detail = { agentId, label: assigned, ...(login.ok ? {} : { reason: login.reason || 'launch-failed' }) }
      const entry = login.ok ? mailboxes.complete(mailbox.id, detail) : mailboxes.fail(mailbox.id, detail.reason, detail)
      if (entry) report(entry, login.ok ? 'completed' : 'failed', detail)
    })
    return mailbox.id
  }
}
