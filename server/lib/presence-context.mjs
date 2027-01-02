import { formatViewingHint } from '../../mcp-server/viewing-hint.mjs'
import { directOwnerChat } from '../../shared/inbox-guidance-hints.mjs'

const RECENT_CHAT_MS = 30 * 60_000

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s} s ago`
  const m = Math.round(s / 60)
  if (m < 90) return `${m} min ago`
  return `${Math.round(m / 60)} h ago`
}

function clock(ms) {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`
}

export function describePresence({ name, here, sinceMs = null, viewing = null, agentId = null, nowMs }) {
  if (!here) {
    const since = Number.isFinite(sinceMs) ? ` since ${clock(sinceMs)}` : ''
    return `[presence] ${name} is away (no app connection${since}).`
  }
  const hint = formatViewingHint(viewing).replace(/^ \[|\]$/g, '')
  const chatInView = !!agentId && Array.isArray(viewing?.chatTargetsInView) && viewing.chatTargetsInView.includes(agentId)
  const parts = [hint && `, ${hint}`, chatInView && '; chat with you in view'].filter(Boolean).join('')
  const evidence = [
    Number.isFinite(viewing?.lastInputAtAny ?? viewing?.lastInputAt) && `last input ${ago(nowMs - (viewing.lastInputAtAny ?? viewing.lastInputAt))}`,
    Number.isFinite(viewing?.updatedAt) && `reported ${ago(nowMs - viewing.updatedAt)}`,
  ].filter(Boolean).join(', ')
  return `[presence] ${name} is here (browser open)${parts}${evidence ? `; ${evidence}` : ''}.`
}

// Add current presence once to an inbox page, beside its newest recent chat
// addressed by the owner to this reader. The stored chat is unchanged.
export function createInboxPresence({ ownerId, ownerName, isHere, presenceSince, viewingFor, now = Date.now }) {
  return function addInboxPresence(messages, agentId) {
    if (agentId === ownerId) return messages
    const nowMs = now()
    const index = messages.findLastIndex(message => {
      const age = nowMs - Date.parse(message.timestamp)
      return age >= 0 && age <= RECENT_CHAT_MS && directOwnerChat(message, agentId, ownerId)
    })
    if (index === -1) return messages
    const here = isHere(ownerId)
    const line = describePresence({
      name: ownerName,
      here,
      sinceMs: here ? null : presenceSince(ownerId),
      viewing: here ? viewingFor(ownerId) : null,
      agentId,
      nowMs,
    })
    return messages.map((message, i) => i === index ? { ...message, ownerPresence: line } : message)
  }
}
