import { observedTerminalReport } from '../../shared/observed-terminal.mjs'

/**
 * Who to tell about an agent that has trouble starting: whoever started it. If
 * that was an agent since retired, whoever started that one, and so on. A
 * launch from a shell records nobody and goes to `fallback`.
 */
export async function whoStarted(agent, { getAgent, fallback }) {
  const seen = new Set([agent?.id])
  for (let id = agent?.metadata?.minted_by; id && !seen.has(id);) {
    seen.add(id)
    const starter = await getAgent(id)
    if (starter && !starter.dead) return starter.id
    id = starter?.metadata?.minted_by
  }
  return fallback
}

/** `stopped` means the launch was refused and ended; otherwise `text` is the question on its terminal. */
export function startupProblemText(label, { stopped, text }, now = new Date().toISOString()) {
  if (stopped) return `**\`${label}\` did not start.** ${text}`
  return `**\`${label}\` is waiting at a question** that tlda doesn't answer for it, so it hasn't started. Answer it in the agent's terminal: \`tlda agent attach ${label}\`.\n\n${observedTerminalReport(label, text, now)}`
}
