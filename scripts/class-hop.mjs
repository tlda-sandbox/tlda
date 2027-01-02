#!/usr/bin/env node
// Pure-TCP/SNI passthrough hop for the Classroom server (no TLS termination,
// no student keys on the edge, no payload/IP/SNI logging — counts only).
//
// Architecture (credited binary stream mux over pinned TLS 1.3 mTLS):
//   - The origin (office iMac) dials OUT to the edge (Fly) on the tunnel port
//     using pinned mutual TLS. The edge has zero Tailscale/network access into
//     the iMac or tailnet; it can only send streams back over connections the
//     origin explicitly opened, and the origin only dials its single configured
//     local target (e.g. Caddy on 127.0.0.1:5291 or class tailnet :443 in
//     rehearsal).
//   - Over each authenticated mTLS socket, a minimal 9-byte-header stream mux
//     multiplexes public :443 TCP connections with per-stream flow control
//     (256 KiB window, 32 KiB max frame for fairness), clean TCP half-close,
//     and 15 s PING/PONG liveness detection.
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import tls from 'node:tls'
import { pathToFileURL } from 'node:url'

const FRAME_OPEN = 1
const FRAME_OK = 2
const FRAME_DATA = 3
const FRAME_WIN = 4
const FRAME_END = 5
const FRAME_RST = 6
const FRAME_PING = 7
const FRAME_PONG = 8

const HEADER_BYTES = 9
const MAX_FRAME_BYTES = 32_768
const INITIAL_WINDOW = 262_144
const WINDOW_ACK_THRESHOLD = 65_536
const DEFAULT_PING_INTERVAL_MS = 15_000
const DEFAULT_PING_TIMEOUT_MS = 10_000
const DEFAULT_HOLD_MS = 5_000
const DEFAULT_STATS_INTERVAL_MS = 60_000

function loadPem(pemValue, filePath, label) {
  if (pemValue) return pemValue.includes('\\n') && !pemValue.includes('\n') ? pemValue.replace(/\\n/g, '\n') : pemValue
  if (filePath) return readFileSync(filePath, 'utf8')
  throw new Error(`class-hop: missing ${label}`)
}

function certFingerprint(pem) {
  return new X509Certificate(pem).fingerprint256
}

function peerMatchesFingerprint(tlsSocket, expectedFingerprint) {
  const peer = tlsSocket.getPeerCertificate(true)
  if (!peer || !peer.raw) return false
  try {
    return new X509Certificate(peer.raw).fingerprint256 === expectedFingerprint
  } catch {
    return false
  }
}

function encodeFrame(type, id, payload = null) {
  const len = payload ? payload.length : 0
  const buf = Buffer.allocUnsafe(HEADER_BYTES + len)
  buf[0] = type
  buf.writeUInt32BE(id >>> 0, 1)
  buf.writeUInt32BE(len >>> 0, 5)
  if (payload && len > 0) payload.copy(buf, HEADER_BYTES)
  return buf
}

function encodeWindowFrame(id, delta) {
  const payload = Buffer.allocUnsafe(4)
  payload.writeUInt32BE(delta >>> 0, 0)
  return encodeFrame(FRAME_WIN, id, payload)
}

class MuxSession {
  constructor(socket, { pingIntervalMs = DEFAULT_PING_INTERVAL_MS, pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS, onOpen = null, onClose = null } = {}) {
    this.socket = socket
    this.onOpen = onOpen
    this.onClose = onClose
    this.closed = false
    this.nextId = 1
    this.streams = new Map()
    this.rxChunks = []
    this.rxLen = 0
    this.pingTimer = null
    this.pongTimer = null

    socket.setNoDelay(true)
    socket.setKeepAlive(true, 30_000)

    socket.on('data', (chunk) => this.#onData(chunk))
    socket.on('error', () => this.destroy())
    socket.on('close', () => this.#cleanup())

    if (pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => {
        if (this.closed || this.pongTimer) return
        this.sendFrame(FRAME_PING, 0)
        this.pongTimer = setTimeout(() => this.destroy(), pingTimeoutMs)
        this.pongTimer.unref?.()
      }, pingIntervalMs)
      this.pingTimer.unref?.()
    }
  }

  sendFrame(type, id, payload = null) {
    if (this.closed || this.socket.destroyed) return false
    try {
      return this.socket.write(encodeFrame(type, id, payload))
    } catch {
      this.destroy()
      return false
    }
  }

  sendWindow(id, delta) {
    if (this.closed || this.socket.destroyed || delta <= 0) return
    try {
      this.socket.write(encodeWindowFrame(id, delta))
    } catch {
      this.destroy()
    }
  }

  openStream(tcpSocket, { onReady, onFail, onDone }) {
    if (this.closed) {
      onFail?.()
      return null
    }
    const id = this.nextId
    this.nextId = (this.nextId + 1) & 0x7fffffff || 1
    const state = {
      id,
      tcp: tcpSocket,
      ready: false,
      closed: false,
      sendWindow: INITIAL_WINDOW,
      unackedRecv: 0,
      pausedByWindow: false,
      onReady,
      onFail,
      onDone,
    }
    this.streams.set(id, state)
    tcpSocket.once('close', () => {
      if (!state.ready && !state.closed) {
        this.#dropStream(state, true)
      }
    })
    this.sendFrame(FRAME_OPEN, id)
    return state
  }

  acceptStream(id, tcpSocket, onDone) {
    const state = {
      id,
      tcp: tcpSocket,
      ready: true,
      closed: false,
      sendWindow: INITIAL_WINDOW,
      unackedRecv: 0,
      pausedByWindow: false,
      onDone,
    }
    this.streams.set(id, state)
    this.sendFrame(FRAME_OK, id)
    this.#wireTcp(state)
    return state
  }

  #wireTcp(state) {
    const { tcp, id } = state
    tcp.setNoDelay(true)
    tcp.setKeepAlive(true, 30_000)

    const flushSlice = (buf) => {
      let offset = 0
      while (offset < buf.length) {
        if (state.closed || this.closed) return
        const chunkLen = Math.min(MAX_FRAME_BYTES, buf.length - offset)
        const slice = offset === 0 && chunkLen === buf.length ? buf : buf.subarray(offset, offset + chunkLen)
        offset += chunkLen
        state.sendWindow -= chunkLen
        this.sendFrame(FRAME_DATA, id, slice)
      }
      if (state.sendWindow <= 0 && !state.pausedByWindow) {
        state.pausedByWindow = true
        tcp.pause()
      }
    }

    tcp.on('data', (chunk) => {
      if (state.closed || this.closed) return
      flushSlice(chunk)
    })
    tcp.on('end', () => {
      if (!state.closed) this.sendFrame(FRAME_END, id)
    })
    tcp.on('error', () => {
      this.#dropStream(state, true)
    })
    tcp.on('close', () => {
      this.#dropStream(state, !tcp.readableEnded)
    })
    tcp.resume()
  }

  #dropStream(state, sendReset) {
    if (state.closed) return
    state.closed = true
    this.streams.delete(state.id)
    if (sendReset && !this.closed) this.sendFrame(FRAME_RST, state.id)
    if (!state.tcp.destroyed) {
      if (sendReset) state.tcp.destroy()
      else state.tcp.end()
    }
    if (!state.ready) state.onFail?.()
    else state.onDone?.()
  }

  #onData(chunk) {
    this.rxChunks.push(chunk)
    this.rxLen += chunk.length

    while (this.rxLen >= HEADER_BYTES) {
      const header = this.#peek(HEADER_BYTES)
      const type = header[0]
      const id = header.readUInt32BE(1)
      const len = header.readUInt32BE(5)
      if (len > MAX_FRAME_BYTES + 64) {
        this.destroy()
        return
      }
      if (this.rxLen < HEADER_BYTES + len) return
      this.#consume(HEADER_BYTES)
      const payload = len > 0 ? this.#consume(len) : null
      this.#dispatch(type, id, payload)
      if (this.closed) return
    }
  }

  #peek(n) {
    if (this.rxChunks[0].length >= n) return this.rxChunks[0].subarray(0, n)
    const out = Buffer.allocUnsafe(n)
    let off = 0
    for (const c of this.rxChunks) {
      const take = Math.min(c.length, n - off)
      c.copy(out, off, 0, take)
      off += take
      if (off === n) break
    }
    return out
  }

  #consume(n) {
    this.rxLen -= n
    if (this.rxChunks[0].length === n) return this.rxChunks.shift()
    if (this.rxChunks[0].length > n) {
      const head = this.rxChunks[0].subarray(0, n)
      this.rxChunks[0] = this.rxChunks[0].subarray(n)
      return head
    }
    const out = Buffer.allocUnsafe(n)
    let off = 0
    while (off < n) {
      const first = this.rxChunks[0]
      const need = n - off
      if (first.length <= need) {
        first.copy(out, off)
        off += first.length
        this.rxChunks.shift()
      } else {
        first.copy(out, off, 0, need)
        this.rxChunks[0] = first.subarray(need)
        off += need
      }
    }
    return out
  }

  #dispatch(type, id, payload) {
    if (type === FRAME_PING) {
      this.sendFrame(FRAME_PONG, 0)
      return
    }
    if (type === FRAME_PONG) {
      if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null }
      return
    }
    if (type === FRAME_OPEN) {
      if (this.onOpen) this.onOpen(id, this)
      else this.sendFrame(FRAME_RST, id)
      return
    }
    const state = this.streams.get(id)
    if (!state) return

    if (type === FRAME_OK) {
      if (state.ready) return
      state.ready = true
      state.onReady?.()
      this.#wireTcp(state)
      return
    }
    if (type === FRAME_DATA && payload) {
      if (state.tcp.destroyed || state.tcp.writableEnded) {
        this.#dropStream(state, true)
        return
      }
      const ok = state.tcp.write(payload)
      const credit = () => {
        if (state.closed || this.closed) return
        state.unackedRecv += payload.length
        if (state.unackedRecv >= WINDOW_ACK_THRESHOLD) {
          const delta = state.unackedRecv
          state.unackedRecv = 0
          this.sendWindow(id, delta)
        }
      }
      if (ok) credit()
      else state.tcp.once('drain', credit)
      return
    }
    if (type === FRAME_WIN && payload && payload.length === 4) {
      state.sendWindow += payload.readUInt32BE(0)
      if (state.pausedByWindow && state.sendWindow > 0 && !state.closed && !state.tcp.destroyed) {
        state.pausedByWindow = false
        state.tcp.resume()
      }
      return
    }
    if (type === FRAME_END) {
      if (!state.tcp.destroyed) state.tcp.end()
      return
    }
    if (type === FRAME_RST) {
      this.#dropStream(state, false)
      if (!state.tcp.destroyed) state.tcp.destroy()
    }
  }

  destroy() {
    if (!this.socket.destroyed) this.socket.destroy()
    this.#cleanup()
  }

  #cleanup() {
    if (this.closed) return
    this.closed = true
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null }
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null }
    for (const state of [...this.streams.values()]) {
      state.closed = true
      this.streams.delete(state.id)
      if (!state.ready) state.onFail?.()
      else {
        if (!state.tcp.destroyed) state.tcp.destroy()
        state.onDone?.()
      }
    }
    this.onClose?.(this)
  }
}

export function createEdgeHop({
  publicPort = 8444,
  publicHost = '0.0.0.0',
  tunnelPort = 8443,
  tunnelHost = '0.0.0.0',
  key,
  cert,
  peerCert,
  holdMs = DEFAULT_HOLD_MS,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS,
  statsIntervalMs = DEFAULT_STATS_INTERVAL_MS,
  log = console.log,
}) {
  const expectedPeerFp = certFingerprint(peerCert)
  const sessions = []
  let nextSessionIdx = 0
  const waiters = []
  const stats = { active: 0, opened: 0, closed: 0, refused: 0, rejectedTunnels: 0 }

  function readySessions() {
    for (let i = sessions.length - 1; i >= 0; i--) {
      if (sessions[i].closed) sessions.splice(i, 1)
    }
    return sessions
  }

  function pickSession(exclude = null) {
    const pool = readySessions()
    if (!pool.length) return null
    for (let i = 0; i < pool.length; i++) {
      const candidate = pool[nextSessionIdx++ % pool.length]
      if (candidate !== exclude) return candidate
    }
    return exclude && pool.includes(exclude) ? exclude : pool[0]
  }

  function waitForSession(deadline) {
    const existing = pickSession()
    if (existing) return Promise.resolve(existing)
    const remaining = deadline - Date.now()
    if (remaining <= 0) return Promise.resolve(null)
    return new Promise((resolve) => {
      const entry = {
        resolve: (session) => {
          clearTimeout(entry.timer)
          resolve(session)
        },
        timer: setTimeout(() => {
          const idx = waiters.indexOf(entry)
          if (idx >= 0) waiters.splice(idx, 1)
          resolve(null)
        }, remaining),
      }
      entry.timer.unref?.()
      waiters.push(entry)
    })
  }

  function notifyWaiters(session) {
    while (waiters.length && !session.closed) {
      waiters.shift().resolve(session)
    }
  }

  const tunnelServer = tls.createServer({
    key,
    cert,
    ca: [peerCert],
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
  }, (tlsSocket) => {
    if (!tlsSocket.authorized || !peerMatchesFingerprint(tlsSocket, expectedPeerFp)) {
      stats.rejectedTunnels++
      tlsSocket.destroy()
      return
    }
    const session = new MuxSession(tlsSocket, {
      pingIntervalMs,
      pingTimeoutMs,
      onClose: (closedSession) => {
        const idx = sessions.indexOf(closedSession)
        if (idx >= 0) sessions.splice(idx, 1)
        log(`[class-hop] role=edge event=tunnel-down tunnels=${sessions.length} active=${stats.active}`)
      },
    })
    sessions.push(session)
    log(`[class-hop] role=edge event=tunnel-up tunnels=${sessions.length} active=${stats.active}`)
    notifyWaiters(session)
  })

  tunnelServer.on('tlsClientError', () => {
    stats.rejectedTunnels++
  })

  function attachClient(client, deadline, triedSession = null) {
    if (client.destroyed) return
    const session = pickSession(triedSession)
    if (!session) {
      waitForSession(deadline).then((waited) => {
        if (!waited || client.destroyed) {
          stats.refused++
          client.destroy()
          return
        }
        attachClient(client, deadline, null)
      })
      return
    }
    session.openStream(client, {
      onReady: () => {
        stats.active++
        stats.opened++
      },
      onFail: () => {
        if (client.destroyed) return
        if (Date.now() < deadline && readySessions().some(s => s !== session)) {
          attachClient(client, deadline, session)
        } else {
          stats.refused++
          client.destroy()
        }
      },
      onDone: () => {
        stats.active = Math.max(0, stats.active - 1)
        stats.closed++
      },
    })
  }

  const publicServer = net.createServer((client) => {
    client.pause()
    client.on('error', () => client.destroy())
    attachClient(client, Date.now() + holdMs)
  })

  const statsTimer = statsIntervalMs > 0 ? setInterval(() => {
    log(`[class-hop] role=edge tunnels=${readySessions().length} active=${stats.active} opened=${stats.opened} closed=${stats.closed} refused=${stats.refused} rejectedTunnels=${stats.rejectedTunnels}`)
  }, statsIntervalMs) : null
  statsTimer?.unref?.()

  return {
    stats,
    get tunnelCount() { return readySessions().length },
    async listen() {
      await new Promise((resolve, reject) => {
        tunnelServer.once('error', reject)
        tunnelServer.listen(tunnelPort, tunnelHost, () => {
          tunnelServer.removeListener('error', reject)
          resolve()
        })
      })
      await new Promise((resolve, reject) => {
        publicServer.once('error', reject)
        publicServer.listen(publicPort, publicHost, () => {
          publicServer.removeListener('error', reject)
          resolve()
        })
      })
      const pubAddr = publicServer.address()
      const tunAddr = tunnelServer.address()
      log(`[class-hop] role=edge listening public=${pubAddr.address}:${pubAddr.port} tunnel=${tunAddr.address}:${tunAddr.port}`)
      return { publicPort: pubAddr.port, tunnelPort: tunAddr.port }
    },
    async close() {
      if (statsTimer) clearInterval(statsTimer)
      for (const entry of waiters.splice(0)) entry.resolve(null)
      for (const session of [...sessions]) session.destroy()
      sessions.length = 0
      await Promise.all([
        new Promise(resolve => publicServer.close(() => resolve())),
        new Promise(resolve => tunnelServer.close(() => resolve())),
      ])
    },
  }
}

export function createOriginHop({
  edgeHost,
  edgePort = 8443,
  targetHost,
  targetPort = 443,
  key,
  cert,
  peerCert,
  poolSize = 4,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS,
  statsIntervalMs = DEFAULT_STATS_INTERVAL_MS,
  reconnectMinMs = 250,
  reconnectMaxMs = 2_000,
  log = console.log,
}) {
  const expectedPeerFp = certFingerprint(peerCert)
  const activeSessions = new Set()
  const activeSockets = new Set()
  const retryTimers = new Set()
  const stats = { active: 0, opened: 0, closed: 0, targetErrors: 0, reconnects: 0 }
  let closed = false

  function handleOpen(id, session) {
    const upstream = net.connect({ host: targetHost, port: targetPort })
    upstream.pause()
    let settled = false

    upstream.once('connect', () => {
      if (session.closed) {
        upstream.destroy()
        return
      }
      settled = true
      stats.active++
      stats.opened++
      session.acceptStream(id, upstream, () => {
        stats.active = Math.max(0, stats.active - 1)
        stats.closed++
      })
    })

    upstream.once('error', () => {
      if (settled) return
      settled = true
      stats.targetErrors++
      if (!session.closed) session.sendFrame(FRAME_RST, id)
    })
  }

  function spawnSlot(slotIndex, attempt = 0) {
    if (closed) return
    const socket = tls.connect({
      host: edgeHost,
      port: edgePort,
      key,
      cert,
      ca: [peerCert],
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
      checkServerIdentity: () => undefined,
    })
    activeSockets.add(socket)
    let connected = false
    let scheduled = false

    const scheduleReconnect = () => {
      activeSockets.delete(socket)
      if (closed || scheduled) return
      scheduled = true
      stats.reconnects++
      const nextAttempt = connected ? 0 : attempt + 1
      const delay = Math.min(reconnectMaxMs, reconnectMinMs * (2 ** Math.min(nextAttempt, 4)))
      const timer = setTimeout(() => {
        retryTimers.delete(timer)
        spawnSlot(slotIndex, nextAttempt)
      }, delay)
      timer.unref?.()
      retryTimers.add(timer)
    }

    socket.once('secureConnect', () => {
      if (!socket.authorized || !peerMatchesFingerprint(socket, expectedPeerFp)) {
        socket.destroy(new Error('edge certificate fingerprint mismatch'))
        return
      }
      connected = true
      const session = new MuxSession(socket, {
        pingIntervalMs,
        pingTimeoutMs,
        onOpen: handleOpen,
        onClose: (s) => {
          activeSessions.delete(s)
          scheduleReconnect()
        },
      })
      activeSessions.add(session)
      log(`[class-hop] role=origin event=tunnel-up slot=${slotIndex} tunnels=${activeSessions.size} active=${stats.active}`)
    })

    socket.on('error', scheduleReconnect)
    socket.on('close', scheduleReconnect)
  }

  const statsTimer = statsIntervalMs > 0 ? setInterval(() => {
    log(`[class-hop] role=origin tunnels=${activeSessions.size} active=${stats.active} opened=${stats.opened} closed=${stats.closed} targetErrors=${stats.targetErrors} reconnects=${stats.reconnects}`)
  }, statsIntervalMs) : null
  statsTimer?.unref?.()

  return {
    stats,
    get tunnelCount() { return activeSessions.size },
    start() {
      log(`[class-hop] role=origin starting pool=${poolSize} edge=${edgeHost}:${edgePort} target=${targetHost}:${targetPort}`)
      for (let i = 0; i < poolSize; i++) spawnSlot(i, 0)
    },
    async close() {
      closed = true
      if (statsTimer) clearInterval(statsTimer)
      for (const timer of retryTimers) clearTimeout(timer)
      retryTimers.clear()
      for (const session of [...activeSessions]) session.destroy()
      for (const socket of [...activeSockets]) {
        if (!socket.destroyed) socket.destroy()
      }
      activeSessions.clear()
      activeSockets.clear()
    },
  }
}

function parseIntEnv(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) throw new Error(`class-hop: ${name} must be a non-negative integer`)
  return n
}

async function main() {
  const role = process.env.CLASS_HOP_ROLE || process.argv.find(a => a.startsWith('--role='))?.slice(7)
  if (role !== 'edge' && role !== 'origin') {
    console.error('Usage: CLASS_HOP_ROLE=edge|origin node scripts/class-hop.mjs')
    process.exit(1)
  }
  const key = loadPem(process.env.CLASS_HOP_KEY_PEM, process.env.CLASS_HOP_KEY_FILE, 'CLASS_HOP_KEY_PEM or CLASS_HOP_KEY_FILE')
  const cert = loadPem(process.env.CLASS_HOP_CERT_PEM, process.env.CLASS_HOP_CERT_FILE, 'CLASS_HOP_CERT_PEM or CLASS_HOP_CERT_FILE')
  const peerCert = loadPem(process.env.CLASS_HOP_PEER_CERT_PEM, process.env.CLASS_HOP_PEER_CERT_FILE, 'CLASS_HOP_PEER_CERT_PEM or CLASS_HOP_PEER_CERT_FILE')

  if (role === 'edge') {
    const hop = createEdgeHop({
      publicPort: parseIntEnv('CLASS_HOP_PUBLIC_PORT', 8444),
      publicHost: process.env.CLASS_HOP_PUBLIC_HOST || '0.0.0.0',
      tunnelPort: parseIntEnv('CLASS_HOP_TUNNEL_PORT', 8443),
      tunnelHost: process.env.CLASS_HOP_TUNNEL_HOST || '0.0.0.0',
      holdMs: parseIntEnv('CLASS_HOP_HOLD_MS', DEFAULT_HOLD_MS),
      statsIntervalMs: parseIntEnv('CLASS_HOP_STATS_INTERVAL_MS', DEFAULT_STATS_INTERVAL_MS),
      key,
      cert,
      peerCert,
    })
    await hop.listen()
    const shutdown = () => { void hop.close().finally(() => process.exit(0)) }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    return
  }

  const edgeHost = process.env.CLASS_HOP_EDGE_HOST
  const targetHost = process.env.CLASS_HOP_TARGET_HOST
  if (!edgeHost || !targetHost) {
    console.error('class-hop: origin requires CLASS_HOP_EDGE_HOST and CLASS_HOP_TARGET_HOST')
    process.exit(1)
  }
  const hop = createOriginHop({
    edgeHost,
    edgePort: parseIntEnv('CLASS_HOP_EDGE_PORT', 8443),
    targetHost,
    targetPort: parseIntEnv('CLASS_HOP_TARGET_PORT', 443),
    poolSize: parseIntEnv('CLASS_HOP_POOL_SIZE', 4),
    statsIntervalMs: parseIntEnv('CLASS_HOP_STATS_INTERVAL_MS', DEFAULT_STATS_INTERVAL_MS),
    key,
    cert,
    peerCert,
  })
  hop.start()
  const shutdown = () => { void hop.close().finally(() => process.exit(0)) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message || err)
    process.exit(1)
  })
}
