// A browser that opens tlda with no name makes one up. It is a guest: the name
// lives in the browser and on its connection, and becomes a stored person just
// before the first thing the guest does. Looking leaves nothing behind.
//
// These are the messages a browser sends to show a page, or that keep a setting
// under an id. None needs the person stored. Every other type stores the guest
// first, one added later included, so an action is always a person's.
const LOOKING = new Set([
  'login', 'register', 'logout',
  'heartbeat', 'viewing', 'prefs-get-all', 'prefs-set',
  'agents-page', 'agent-contacts', 'agent-accounts', 'agent-move-options', 'store-agents-by-ids', 'resolve-agent', 'fleet-roster-truth',
  'tasks-page', 'task-by-id', 'task-events', 'event-by-id', 'items', 'suggestions-get', 'unread-count', 'chat-plan', 'web-chats',
  'subscribe-filter', 'unsubscribe-filter', 'fleet-search', 'fleet-search-stats', 'shared-docs-get',
])

export const guestIsOnlyLooking = type => LOOKING.has(type)

/**
 * `store(ws, guest)` writes the person through ordinary registration.
 * `isStored(id)` says whether that person now exists.
 */
export function createGuestPeople({ sockets, store, isStored }) {
  return {
    bind(ws, agent) { ws._tldaGuest = agent },
    release(ws) { ws._tldaGuest = null },

    /** The guest an open connection holds under this id, for a read that needs the person's row. */
    find(id) {
      for (const ws of sockets()) if (id && ws._tldaGuest?.id === id) return ws._tldaGuest
      return null
    },

    /** Store this connection's guest before `type` is handled. Messages that arrive together wait for one write. */
    async beforeMessage(ws, type) {
      const guest = ws._tldaGuest
      if (!guest || guestIsOnlyLooking(type)) return
      ws._tldaGuestStoring ??= (async () => {
        try {
          await store(ws, guest)
          if (!await isStored(guest.id)) throw new Error(`${guest.friendly_name || guest.id} could not be saved as a person, so nothing was sent. Reload the page and try again.`)
          if (ws._tldaGuest === guest) ws._tldaGuest = null
        } finally { ws._tldaGuestStoring = null }
      })()
      await ws._tldaGuestStoring
    },
  }
}
