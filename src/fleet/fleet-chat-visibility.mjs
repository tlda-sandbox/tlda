import { runtimeStatusName } from '../../shared/fleet-runtime-status.mjs'
import { isUsageLimitRefusal } from '../../shared/fleet-event-activity.mjs'

// The recipients of a delivery may include observers. Only the addressed
// people belong on its To line, in their Inbox and on their read receipts.
export function recipientIds(m) {
  if (Array.isArray(m?.addressed_to)) return m.addressed_to.filter(Boolean)
  if (Array.isArray(m?.metadata?.addressed_to)) return m.metadata.addressed_to.filter(Boolean)
  return Array.isArray(m?.recipients) ? m.recipients.filter(Boolean) : []
}

// Diagnostic events remain in the agent's history. Observing that agent's
// conversation must not turn its compiler output into the reader's problem.
// This reads event facts, never today's subscriptions or historical addresses.
function eventMetadata(event) {
  let meta = event?.metadata
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta) } catch { meta = null }
  }
  return meta
}

export function isAgentDiagnosticEvent(event) {
  const meta = eventMetadata(event)
  const type = event?.event_type || event?.type
  if (type === 'activity' || event?._activity) {
    return !!(meta?.result?.error || event?._toolResult?.error) ||
      ['error', 'failed'].includes(meta?.status || event?._toolStatus)
  }
  if ((event?.from_id || event?.from) !== 'fleet:tlda') return false
  if (['scratch_build_failed', 'build_unattributed'].includes(meta?.type)) return true
  return meta?.type === 'build_result' && !!(
    meta.buildFailed || meta.mirrorFailed || meta.katexError || meta.runtimeError ||
    meta.errors?.length || meta.warnings?.length || meta.lintFindings?.length
  )
}

export function isChatEventVisible(event, viewerIsHuman = true) {
  // The refusal is retained in history and shown as a single footer status.
  if (isUsageLimitRefusal(event.event_type || event.type, event._isText ? { tool: '_text' } : event.metadata, event.text)) return false
  return !viewerIsHuman || !isAgentDiagnosticEvent(event)
}

export function visibleChatEvents(events, viewerIsHuman = true) {
  if (!viewerIsHuman) return events.filter(event => isChatEventVisible(event, false))
  const callKey = event => {
    const id = event?._toolCallId || eventMetadata(event)?.correlationId
    return id ? JSON.stringify([event?.from_id || event?.from || '', id]) : null
  }
  const failedCalls = new Set(events.filter(isAgentDiagnosticEvent).map(callKey).filter(Boolean))
  // A failed completion must take its start row with it, otherwise the human
  // sees a tool that appears to run forever after its failure was removed.
  return events.filter(event => isChatEventVisible(event) && !failedCalls.has(callKey(event)))
}

// Terminal routing is agent-id -> current durable seat. tmux_session is no
// longer server roster truth, so requiring it hides valid awake terminals.
// Hibernation does NOT hide the terminal: a hibernating agent's pane still
// exists and is exactly what the user needs to inspect when something is
// stuck.
export function isTerminalAvailableForAgent(agent) {
  const status = runtimeStatusName(agent)
  return !!agent?.id && !agent?.dead && status !== 'shell'
}
