// Direct /ws/fleet delivery channel truth for managed bots (dev, todd, etc.).
//
// Managed bots do not run an MCP server and do not bind a broker notification
// consumer. They connect directly to `/ws/fleet`, subscribe via
// `subscribe-filter`, and receive `fleet-event` / `filter-event` frames over
// that socket. Treating a connected bot as a missing MCP broker reader caused
// every `ack` sent to `dev` to report "not delivered: recipient's MCP is
// connected but its notification reader is not pulling" and spammed
// `notification-symptom(no-channel)` / `channel-unreachable` to its daemon.

export function isManagedBotAgent(agent) {
  if (!agent || agent.human) return false
  if (agent.metadata?.kind === 'bot' || agent.metadata?.bot) return true
  return Array.isArray(agent.labels) && agent.labels.includes('bot')
}

export function botDirectSocketChannelHealth({
  agent,
  hasOpenSocket,
  now = () => new Date().toISOString(),
} = {}) {
  if (!isManagedBotAgent(agent)) return null
  return {
    symptom: hasOpenSocket ? null : 'no-channel',
    observed_at: now(),
    transport: 'fleet-ws',
  }
}
