// A chat on somebody's own web account that can be started from tlda
// (docs/hosted-events.md, "Web chats"), and what its row says about it.
// Each is a place where an agent can run, like a machine, with the models it has. The
// first is what a chat runs on that nobody chose a model for.
export const WEB_CHAT_PLACES = { google: { prefix: 'gemini', models: ['carbon', 'neon', 'helium'] } }
export const isWebChatPlace = place => typeof place === 'string' && Object.hasOwn(WEB_CHAT_PLACES, place)
// Every place a mint can name that is no connected machine: Claude's cloud, Gemini in
// Antigravity, and the web chats above.
export const isMintPlace = machine => machine === 'cloud' || machine === 'agy' || isWebChatPlace(machine)

// A start has been seen to take eleven minutes. Past these, a chat that has not
// come, or one that took its mail and stopped, may be waiting for its owner to
// allow something. tlda cannot see that.
export const WEB_CHAT_START_MS = 20 * 60 * 1000, WEB_CHAT_QUIET_MS = 10 * 60 * 1000
const MAY_ASK = 'Gemini may be asking you for permission'
const clock = at => new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

// Null when there is nothing to say: the chat is at work, or has no mail waiting.
export function webChatLine(agent, now = Date.now()) {
  const { web_chat: chat, web_chat_called_at: calledAt, web_chat_unread_since: since, web_chat_mail_taken: taken } = agent?.metadata || {}
  if (agent?.dead || !agent?.id?.startsWith('fleet:gemini-')) return null
  const called = Date.parse(calledAt) || 0
  if (taken) {
    const last = Math.max(Date.parse(taken.at) || 0, called)
    return now - last >= WEB_CHAT_QUIET_MS ? `Nothing since ${clock(last)}, and its mail isn't marked done. ${MAY_ASK}` : null
  }
  if (since && now - called >= WEB_CHAT_QUIET_MS) {
    if (now - Date.parse(since) >= WEB_CHAT_START_MS) return `Unread since ${clock(since)}, and it hasn't started. ${MAY_ASK}`
    return calledAt ? `Unread since ${clock(since)}` : 'Starting, takes about ten minutes'
  }
  return chat && !calledAt && !since ? 'Your first message starts it' : null
}
