// Where on the broker each daemon -> server message goes
// (docs/messaging-broker.md). Three kinds:
//
//   durable  a record: kept until the server has handled it. Buffered on disk
//            while the broker is unreachable, published with its operation id
//            as the message id, so a resend is stored once.
//   state    a claim about now, keyed by agent and type: only the newest per
//            key matters, and the broker keeps only that. Durable too -- a
//            liveness verdict sent while the server is down is not lost.
//   live     correlated requests, the hello, and terminal output: meaningful
//            only to a server that is there now.
import { DAEMON_UP_CLASSES } from '../shared/fleet-daemon-subjects.mjs'

const DURABLE_TYPES = new Set([
  'activity-event',
  'agent-route',
  'agent-move-changed',
  'mint-pressure',
  'agent-context',
  'daemon-warning',
  'jsonl-index',
  'native-task-event',
  'native-subagent-event',
  'plan-mode-prompt',
  'prompt-auto-accepted',
  'spawn-startup-failed',
  'terminal-chat',
  'terminal-dead',
  'terminal_attention',
  // Events, not states: each one is a distinct verdict or report, so none may
  // replace another. They were sent only while the socket happened to be up.
  'never-joined',
  'channel-unreachable',
  'wake-base-resolved',
  'wake-account-moved',
])

// A heartbeat is not activity, and activity is never dropped. The server
// assigns these to single overwritten fields, so every one but the newest per
// agent is superseded before anything reads it.
const STATE_TYPES = new Set([
  'activity-health',
  'agent-status',
  'heartbeat',
  'process-liveness',
  'activity-delivery-metrics',
])

// Delivery class of a durable record, each its own server consumer: replies to
// the server's own requests first, human-directed chat next, the rest after.
export const DAEMON_CONTROL_TYPES = new Set(['rpc-reply'])
export const DAEMON_CHAT_TYPES = new Set(['terminal-chat', 'terminal_attention'])

export function daemonMessageClass(type) {
  if (DAEMON_CONTROL_TYPES.has(type)) return 'control'
  if (DAEMON_CHAT_TYPES.has(type)) return 'chat'
  return 'other'
}

export function daemonStateKey(message) {
  return message?.agent_id || message?.agent || '-'
}

/** `{ kind: 'durable', cls }`, `{ kind: 'state', key }` or `{ kind: 'live' }`. */
export function daemonRoute(message) {
  const type = message?.type
  if (!type) return { kind: 'live' }
  // A reply is durable even though it is correlated: the daemon may finish the
  // work after the server stopped waiting, and the server records the outcome.
  if (type === 'rpc-reply' && message.id) return { kind: 'durable', cls: 'control' }
  // Other correlated requests are governed by their caller's timeout.
  if (message.id) return { kind: 'live' }
  // A startup question and its observed clearance must reach the same
  // consumer in order, including when the server reconnects between them.
  if (type === 'agent-startup-problem' && message.resolved === true) return { kind: 'durable', cls: 'chat' }
  if (DURABLE_TYPES.has(type)) {
    const cls = daemonMessageClass(type)
    if (!DAEMON_UP_CLASSES.includes(cls)) throw new Error(`no broker class ${cls} for ${type}`)
    return { kind: 'durable', cls }
  }
  if (STATE_TYPES.has(type)) return { kind: 'state', key: daemonStateKey(message) }
  return { kind: 'live' }
}
