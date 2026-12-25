import { CLAUDE_WORKSPACE_ATTENTION } from '../../shared/terminal-input-policy.mjs'
import { may } from './auth.mjs'

// A server reservation names the daemon up front. A local Claude mint
// establishes ownership through its route. Pin that route on the card and
// check it again when the owner opens the terminal. An agent that already
// logged in can only be asked while waking, on the daemon it runs on now.
export function workspaceReviewSource(agent, seat, daemonKey, { waking = false } = {}) {
  if (!agent?.id || agent.dead || agent.human || !daemonKey || seat?.daemon_key !== daemonKey) return false
  if (!agent.metadata?.shell) return waking
  const target = agent.metadata.spawn_daemon_key
  return target == null ? agent.metadata.kind === 'claude' : target === daemonKey
}

// A pre-login review belongs to the operator's original attention card.
// A bare agent id, a historical card or a card from another route cannot
// stand in for it. The daemon checks the live question on every input.
export function pendingWorkspaceReview({ identity, ownerId, event, agent, seat }) {
  const addressed = event?.metadata?.addressed_to
  if (!may(identity, { type: 'operator-machinery' }, 'write') || !ownerId ||
      !workspaceReviewSource(agent, seat, event?.metadata?.workspaceDaemonKey, { waking: event?.metadata?.workspaceWaking === true }) ||
      event?.type !== 'terminal_attention' || event.from !== agent.id ||
      !Array.isArray(addressed) || addressed.length !== 1 || addressed[0] !== ownerId ||
      !event.recipients?.includes(ownerId) || event.metadata?.reason !== CLAUDE_WORKSPACE_ATTENTION ||
      event.metadata?.agentId !== agent.id || !/^[a-f0-9]{64}$/.test(event.metadata.workspaceReview)) return null
  return event.metadata.workspaceReview
}

// A send-text RPC can resolve with a refusal. Only a positive daemon receipt
// acknowledges dispatch. An RPC error can also arrive after input was written.
export async function terminalSubmitReply(operationId, sendText) {
  let message
  try {
    const result = await sendText()
    if (result?.ok === true) return { id: operationId, result }
    message = result?.ok === false
      ? `Terminal input declined. ${result.reason || result.message || 'The daemon returned ok=false.'}`
      : 'Terminal input outcome unknown. The daemon returned no dispatch receipt.'
  } catch (error) {
    message = `Terminal input outcome unknown. ${error?.message || String(error)}`
  }
  // Older terminal clients display the ordinary error frame. The current
  // composer also settles the request identified by this socket's operation.
  return { id: operationId, error: message, type: 'error', message }
}
