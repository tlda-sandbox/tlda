/**
 * The live source room for the editor's second pane, which shows the file on the
 * other side of a file boundary. The words typed there go to the room as they
 * are typed and other people's arrive the same way, as in the main pane, so
 * scrolling on, reloading, or an agent's save cannot take them.
 */
// @ts-expect-error The package exports this at run time but leaves it out of its types.
import { ReconnectManager } from '@tldraw/sync-core'
import * as Y from 'yjs'
import { onBackendRecovered } from '../tailscale/connectionRecovery'

const FROM_ROOM = 'source-room'

const encode = (update: Uint8Array) => {
  let binary = ''
  for (const byte of update) binary += String.fromCharCode(byte)
  return btoa(binary)
}
const decode = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0))

export interface SourceRoomClient {
  ytext: Y.Text
  /** Resolves with the accepted revision once the room's text is here. */
  ready: Promise<string | null>
  /** Asks the room to send its text for a build. */
  flush: () => void
  /** Leaves the room once everything typed has been handed to it. */
  close: () => void
}

export function joinSourceRoom({ url, editedBy, onStatus, onRemote }: {
  url: () => string
  editedBy: () => string | null
  onStatus: (message: { status: string; error?: string }) => void
  /** Wraps each of the room's own changes, which reach the editor synchronously. */
  onRemote: (apply: () => void) => void
}): SourceRoomClient {
  const ydoc = new Y.Doc()
  const ytext = ydoc.getText('source')
  let synced = false
  let opened = false
  let closing = false
  let ended = false
  let unsent = false
  let flushOwed = false
  let resolveReady: (revision: string | null) => void
  let rejectReady: (error: Error) => void
  const ready = new Promise<string | null>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  // Closing before it was ready is not an error anyone waits to hear about.
  ready.catch(() => {})

  const send = (message: object) => {
    if (!synced || socket._ws?.readyState !== 1) return false
    socket._ws.send(JSON.stringify(message))
    return true
  }
  const end = () => {
    if (ended) return
    ended = true
    unsubscribe()
    reconnect.close()
    socket._ws?.close()
    socket._ws = null
    rejectReady(new Error('Source room closed'))
    ydoc.destroy()
  }
  const lost = () => {
    synced = false
    reconnect.disconnected()
  }
  const socket = {
    _ws: null as WebSocket | null,
    _closeSocket() { this._ws?.close(); this._ws = null; lost() },
    _setNewSocket(ws: WebSocket) {
      this._ws = ws
      synced = false
      ws.addEventListener('open', () => reconnect.connected())
      ws.addEventListener('close', () => { if (!ended && this._ws === ws) lost() })
      ws.addEventListener('error', () => { if (!ended && this._ws === ws) ws.close() })
      ws.addEventListener('message', event => {
        if (ended || this._ws !== ws) return
        let message: any
        try { message = JSON.parse(String(event.data)) } catch { return }
        if (message?.type === 'error') {
          const text = String(message.message || 'source room unavailable')
          if (opened) onStatus({ status: 'error', error: text })
          else { rejectReady(new Error(text)); end() }
        } else if (message?.type === 'sync' || message?.type === 'update') {
          const update = decode(message.update)
          onRemote(() => Y.applyUpdate(ydoc, update, FROM_ROOM))
          if (message.type === 'update') return
          synced = true
          if (!opened) {
            opened = true
            if (message.blocked) onStatus({ status: 'conflict' })
            resolveReady(typeof message.sourceRevision === 'string' ? message.sourceRevision : null)
          } else {
            // Everything typed since the connection dropped, and anything lost with it.
            send({ type: 'update', update: encode(Y.encodeStateAsUpdate(ydoc, Y.encodeStateVectorFromUpdate(update))), editedBy: editedBy() })
            unsent = false
          }
          if (flushOwed) flush()
          if (closing) end()
        } else if (message?.type === 'status') onStatus(message)
      })
    },
  }
  const reconnect = new ReconnectManager(socket as any, url)
  const unsubscribe = onBackendRecovered(() => { if (!ended) reconnect.maybeReconnected() })
  ydoc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === FROM_ROOM) return
    if (!send({ type: 'update', update: encode(update), editedBy: editedBy() })) unsent = true
  })
  const flush = () => { flushOwed = !send({ type: 'flush' }) }
  return {
    ytext,
    ready,
    flush,
    close() {
      closing = true
      if (!unsent && !(flushOwed && opened)) end()
    },
  }
}
