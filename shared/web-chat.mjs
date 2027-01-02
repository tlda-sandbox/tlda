// A chat on somebody's own web account that tlda starts by email
// (docs/hosted-events.md, "Email for web chats"), and what its row says about it.
export const WEB_CHAT_MODELS = { 'gemini-web': { label: 'Gemini on the web', prefix: 'gemini' } }
export const isWebChatModel = model => typeof model === 'string' && Object.hasOwn(WEB_CHAT_MODELS, model)

// Past this, an emailed chat that has not called, or one that took its mail and
// stopped, may be waiting for its owner to allow something. tlda cannot see that.
export const WEB_CHAT_QUIET_MS = 10 * 60 * 1000
const MAY_ASK = 'Gemini may be asking you for permission'
const clock = at => new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

// Null when there is nothing to say: the chat is at work, or has no mail waiting.
export function webChatLine(agent, now = Date.now()) {
  const { web_chat: chat, web_chat_emailed: emailed, web_chat_called_at: calledAt, web_chat_room_at: room, hosted_mail_taken: taken } = agent?.metadata || {}
  if (agent?.dead) return null
  if (room && Date.parse(room) > now) return `All of today's emails are used. The next can go at ${clock(room)}`
  if (emailed?.length) {
    if (now - Date.parse(emailed[0]) < WEB_CHAT_QUIET_MS) return calledAt ? `Emailed at ${clock(emailed[0])}` : 'Starting, takes about ten minutes'
    return `Emailed at ${emailed.map(clock).join(' and ')}, hasn't logged in${calledAt ? ' since' : ''}. ${MAY_ASK}`
  }
  const last = Math.max(Date.parse(taken?.at) || 0, Date.parse(calledAt) || 0)
  if (taken && calledAt && now - last >= WEB_CHAT_QUIET_MS) return `Nothing since ${clock(last)}, and its mail isn't marked done. ${MAY_ASK}`
  return chat && !calledAt ? 'Your first message starts it' : null
}
