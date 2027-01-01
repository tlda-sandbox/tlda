// Presence of an identity from its own open fleet sockets: present while at
// least one is open, absent once the last one closes. A person is here while a
// browser tab is open. A cloud agent can also be observed working by its
// launcher between short-lived MCP connections.
//
// `graceMs` holds an absence open for a reconnect: a client that drops and
// reconnects within it is never reported absent. 0 reports at once.
export function createIdentitySocketPresence({
  socketKey,
  onPresent = () => {},
  onAbsent = () => {},
  graceMs = 0,
  now = Date.now,
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  if (!socketKey) throw new Error('identity socket presence requires the socket property it records the identity on')
  const socketsById = new Map()
  const pendingAbsence = new Map()

  function detach(ws, atMs = now()) {
    const id = ws?.[socketKey] || null
    if (!id) return false
    ws[socketKey] = null
    const sockets = socketsById.get(id)
    if (!sockets?.delete(ws) || sockets.size > 0) return false
    socketsById.delete(id)
    scheduleAbsence(id, atMs)
    return true
  }

  function scheduleAbsence(id, atMs, source) {
    if (!graceMs) {
      onAbsent(id, atMs, source)
      return
    }
    const timer = schedule(() => {
      pendingAbsence.delete(id)
      onAbsent(id, atMs, source)
    }, graceMs)
    timer?.unref?.()
    pendingAbsence.set(id, { timer, source })
  }

  function cancelAbsence(id) {
    const pending = pendingAbsence.get(id)
    if (pending) {
      cancel(pending.timer)
      pendingAbsence.delete(id)
    }
    return pending
  }

  // A point observation refreshes the same grace period without creating
  // a connection. A later socket supersedes its expiry just like a reconnect.
  function observe(id, source, atMs = now()) {
    if (socketsById.has(id)) return
    cancelAbsence(id)
    onPresent(id, atMs, source)
    scheduleAbsence(id, atMs + graceMs, source)
  }

  function attach(ws, id, atMs = now()) {
    if (!ws || !id) throw new Error('identity socket presence attach requires a websocket and an identity')
    if (ws[socketKey] === id && socketsById.get(id)?.has(ws)) return false
    detach(ws, atMs)
    let sockets = socketsById.get(id)
    const wasAbsent = !sockets
    if (!sockets) socketsById.set(id, sockets = new Set())
    sockets.add(ws)
    ws[socketKey] = id
    const pending = cancelAbsence(id)
    if (wasAbsent && (!pending || pending.source)) onPresent(id, atMs)
    return wasAbsent
  }

  return {
    attach,
    detach,
    observe,
    hereIds: () => [...socketsById.keys()],
    connectionCount: id => socketsById.get(id)?.size || 0,
    connectionsFor: id => [...(socketsById.get(id) || [])].filter(ws => ws.readyState === 1),
  }
}
