// One handler for every harness hook. The hook command is a curl that posts
// the harness's raw hook payload to /api/fleet/agent-hook and prints the
// response body (agent-launch/harness/agent-hook-command.mjs), so a hook costs
// a curl, not a node start. The response is exactly what the harness reads on
// stdout, or nothing:
//
// - the activity edge (agent-runtime/hook-status.mjs) goes to the owning
//   daemon as hook evidence, without the response waiting for it;
// - UserPromptSubmit gets the parent's pending native-subagent delivery
//   obligations, the text the notification hook script used to print.

import { hookStatusTransition } from '../../agent-runtime/hook-status.mjs'
import { nativeSubagentObligationsText } from '../../shared/native-subagent-obligations.mjs'

export function createAgentHookHandler({ forwardEvidence, nativeNotificationsFor, logError = console.error }) {
  const quietly = (what, agentId) => error => {
    logError(`agent-hook ${what} failed: agent=${agentId} error=${error?.message || error}`)
    return null
  }

  return async function handleAgentHook({ agentId, event, presenceOnly = false }) {
    const name = event?.hook_event_name
    const transition = presenceOnly ? null : hookStatusTransition(event)
    // The forward to the daemon runs on its own: the hook's output never
    // depends on it, and its round trip was the slow tail of a tool-call hook.
    if (transition) {
      forwardEvidence({ agent_id: agentId, hook_event_name: name, activity: transition.activity, tool: transition.tool })
        .catch(quietly('forward', agentId))
    }
    if (name !== 'UserPromptSubmit') return ''
    const context = await nativeNotificationsFor(agentId)
      .then(items => nativeSubagentObligationsText(items || [])).catch(quietly('native notifications', agentId))
    return context ? JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: context } }) : ''
  }
}
