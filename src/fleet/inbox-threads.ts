import type { ParticipantResolver } from './participant-resolver'
import { recipientIds } from './fleet-chat-visibility.mjs'

// The rail can be shorter than an unanswered wait. A live copy, including
// one with an answer, wins over the same prompt from the opening read.
export function withEarlierQuestions(events: readonly any[],
  history?: readonly { id: number; from: string; timestamp: string }[],
  participants?: ReadonlySet<string>) {
  if (!history?.length) return events
  const held = new Set(events.map(event => Number(event._dbId ?? event.id)))
  const earlier = history.filter(q => !held.has(q.id) && (!participants || participants.has(q.from)))
  if (!earlier.length) return events
  return [...earlier, ...events].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
    || Number(a._dbId ?? a.id) - Number(b._dbId ?? b.id))
}

// Whether a message to me is unread BY ME. `read` is my own state on history
// rows, but on the update the server pushes after a read receipt it means
// "every recipient has read it", so a group message would stay unread for me
// until everyone had read it. `readers` lists who has read the row on every
// row the server resolves, so my own read shows there either way.
export function isUnreadForMe(ev: any, myId: string): boolean {
  if (ev.read === true) return false
  return !(Array.isArray(ev.readers) && ev.readers.includes(myId))
}

// A dot means the latest exchange was an unread message to me. Older unseen
// messages still count individually, even after I've answered a newer one.
export function inboxThreadBuckets(events: any[], resolveParticipant: ParticipantResolver, myId: string) {
  const byPartner = new Map<string, any[]>()
  const unreadByPartner = new Map<string, number>()
  const latest = new Map<string, any>()
  const newByPartner = new Set<string>()
  for (const ev of events) {
    if (ev.type !== 'chat') continue
    const from = resolveParticipant(ev.from || ev.from_id || ev.agent)
    // A recipient that resolves to no known agent is dropped, not threaded
    // under a null partner.
    const recipients = recipientIds(ev)
      .map((id: string) => resolveParticipant(id))
      .filter((id: string | null): id is string => !!id)
    // Determine the non-me parties. A group message has several, and belongs
    // in the thread of each of them.
    let partners: string[] = []
    const toMe = recipients.includes(myId)
    if (toMe) partners = from ? [from] : []
    else if (from === myId) partners = recipients
    else continue // no side is me (shouldn't happen given the filter)
    for (const partner of partners) {
      if (!partner || partner === myId) continue
      if (!byPartner.has(partner)) byPartner.set(partner, [])
      byPartner.get(partner)!.push(ev)
      const unread = toMe && isUnreadForMe(ev, myId)
      if (unread) unreadByPartner.set(partner, (unreadByPartner.get(partner) || 0) + 1)
      const previous = latest.get(partner)
      if (previous && (previous.timestamp > ev.timestamp || (previous.timestamp === ev.timestamp &&
        Number(previous._dbId ?? previous.id) > Number(ev._dbId ?? ev.id)))) continue
      latest.set(partner, ev)
      if (unread) newByPartner.add(partner)
      else newByPartner.delete(partner)
    }
  }
  return { byPartner, unreadByPartner, newByPartner }
}

// What an opened thread asks its messages by: the correspondent's name, or its
// id when it has none. The app itself is asked for by id although it has a
// name. A name's history covers everyone who ever carried that word as a name
// or label, and "tlda" was a label on hundreds of agents, so by name the read
// ran past the server's time limit and the opened row showed no messages.
export function inboxDmLabel(partnerId: string, friendlyName: string | null | undefined): string {
  return partnerId === 'fleet:tlda' ? partnerId : friendlyName || partnerId
}

// Whether older inbox history remains unloaded, after one subscription
// callback. Only a history page carries the server's end-of-history answer
// (`hasMore`, false once its read of the source ran short); a live arrival or an
// update says nothing about older history and leaves the previous answer. A
// history page that failed or came back truncated may be incomplete, so it
// counts as older history remaining.
export function olderHistoryUnloaded(
  previous: boolean,
  meta: { hasMore?: boolean, error?: string | null, truncated?: boolean } | null | undefined,
): boolean {
  if (!meta || !('hasMore' in meta)) return previous
  if (meta.error || meta.truncated) return true
  return meta.hasMore === true
}
