import { cardIsBuiltFromResult } from '../../shared/activity-tool-classification.mjs'
import { boundActivityMetadata, boundActivityPayload } from '../../shared/activity-payload-bounds.mjs'
import { hasExplicitLocalFileLink } from '../../shared/chat-local-link-safety.mjs'
import { IMAGE_DELIVERY_MAX_BYTES, isImageAttachment } from '../../shared/image-attachments.mjs'

const READ_IMAGE_TOOL_RE = /^(?:read|read_file|view_file|view_image)$/i
const READ_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i
export const READ_IMAGE_MAX_BYTES = IMAGE_DELIVERY_MAX_BYTES

export function isPreviewableImagePath(filePath) {
  const raw = String(filePath || '').trim()
  if (!raw || /[\r\n]/.test(raw)) return false
  if (/^(?:https?:|data:|blob:)/i.test(raw)) return false
  return READ_IMAGE_EXT_RE.test(raw)
}

export function readImagePathForUpload(msg) {
  if (!msg || !READ_IMAGE_TOOL_RE.test(String(msg.tool || '').trim())) return null
  if (Array.isArray(msg.inlineAttachments) && msg.inlineAttachments.length > 0) return null
  // Upload once on settled successful reads; never on in-flight starts or failed/cancelled reads.
  const status = typeof msg.status === 'string' ? msg.status.trim().toLowerCase() : ''
  if (status === 'started' || status === 'error' || status === 'cancelled' || status === 'failed') return null
  if (msg.result?.error) return null
  const input = msg.input && typeof msg.input === 'object' ? msg.input : null
  const candidates = [
    input?.file_path,
    input?.path,
    input?.Path,
    input?.AbsolutePath,
    input?.image_path,
    msg.arg,
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (isPreviewableImagePath(trimmed)) return trimmed
  }
  return null
}

function encodePathForMarkdownHref(filePath) {
  return String(filePath)
    .split('/')
    .map((segment, index) => {
      if (index === 0 && (segment === '' || segment === '~')) return segment
      return encodeURIComponent(segment)
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29')
    })
    .join('/')
}

export async function resolveActivityFileLinks(msg, rechat) {
  if (msg?.tool === '_text' && hasExplicitLocalFileLink(msg.arg)) {
    const resolved = await rechat({ agent_id: msg.agent_id, text: msg.arg })
    return { ...msg, arg: resolved.resolvedMessage, inlineAttachments: resolved.inlineAttachments }
  }
  const imagePath = readImagePathForUpload(msg)
  if (!imagePath) return msg
  try {
    const resolved = await rechat({
      agent_id: msg.agent_id,
      text: `![image](${encodePathForMarkdownHref(imagePath)})`,
      maxBytes: READ_IMAGE_MAX_BYTES,
    })
    const validImages = (resolved?.inlineAttachments || []).filter(att =>
      att
      && !att.broken
      && typeof att.url === 'string'
      && att.url.trim().length > 0
      && (isImageAttachment(att) || isPreviewableImagePath(att.name || att.path)),
    )
    if (!validImages.length) return msg
    return { ...msg, inlineAttachments: validImages.slice(0, 1) }
  } catch {
    // Missing, unreadable, oversized, or cwd-unavailable image reads fall back
    // silently to the normal text Read row.
    return msg
  }
}

// The task a delegation created, as its result names it: "… delegated
// [fleet:…] to …" or "Delegated to x [fleet:…]: …".
function delegationResultTaskId(result) {
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? '')
  return text.match(/\bfleet:[0-9a-f]{4}-[0-9a-z]{6,}\b/)?.[0] || null
}

export function shouldStoreDaemonActivity(msg) {
  return msg?.tool !== '_usage' && msg?.tool !== '_prettyResult'
}

export function finiteMessageMs(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function configuredAgentPreambleRef(agent) {
  const configured = agent?.metadata?.chatPreamble
  const doc = typeof configured?.doc === 'string' ? configured.doc.trim() : ''
  if (!doc) return null
  const version = typeof configured.version === 'string' && configured.version.trim()
    ? configured.version.trim()
    : null
  return { doc, version }
}

export function normalizeDaemonActivityEvent(msg, { serverReceivedAtMs = Date.now(), serverBroadcastQueuedAtMs = Date.now() } = {}) {
  const {
    tool,
    arg,
    input,
    ts,
    usage,
    prettyResult,
    result,
    origTool,
    status,
    duration,
    thinkingDurationMs,
    correlationId,
    project,
    sourceFile,
    preambleRef,
    daemon_received_at,
    daemon_received_at_ms,
    daemon_sent_at,
    daemon_sent_at_ms,
  } = msg || {}

  const activityLatency = {
    jsonlTs: ts || null,
    daemonReceivedAt: daemon_received_at || null,
    daemonReceivedAtMs: finiteMessageMs(daemon_received_at_ms),
    daemonSentAt: daemon_sent_at || null,
    daemonSentAtMs: finiteMessageMs(daemon_sent_at_ms),
    serverReceivedAt: new Date(serverReceivedAtMs).toISOString(),
    serverReceivedAtMs,
    serverBroadcastQueuedAt: new Date(serverBroadcastQueuedAtMs).toISOString(),
    serverBroadcastQueuedAtMs,
  }

  return {
    text: tool === '_text' ? boundActivityPayload(arg || '') : (tool || ''),
    metadata: boundActivityMetadata({
      tool,
      arg,
      input,
      usage,
      // A result crosses only for the cards that cannot be drawn without it:
      // unknown Codex natives, delegate(help: true), and the tools
      // RESULT_BEARING_CARDS names. The
      // rest of the pretty-print cards re-read what they show at render time,
      // so carrying their output here would be payload nobody reads.
      prettyResult: input?._unknownCodexToolKind || cardIsBuiltFromResult(tool, input) ? prettyResult : null,
      // The one fact a delegation's card needs from its result: the task it
      // created, whose stored brief the card reads. A delegation by file names
      // no task in its arguments. The result text itself does not cross. An
      // ordinary delegation carries no prettyResult (only the help form is a
      // card built from its result), so its task id is read from the result's
      // outcome line, which the Antigravity, Codex and Claude extractors send.
      result,
      resultTaskId: /delegate$/.test(String(tool || '')) ? delegationResultTaskId(prettyResult || result?.line || result) : null,
      origTool,
      status,
      duration,
      thinkingDurationMs,
      correlationId,
      project,
      sourceFile,
      preambleRef,
      ...(msg.inlineAttachments?.length ? { inline_attachments: msg.inlineAttachments } : {}),
      ...(msg?.synthetic ? { synthetic: true } : {}),
      activityLatency,
    }),
    // Placement follows the event's arrival in the fleet log. The original
    // tool/session time remains in activityLatency.jsonlTs above.
    timestamp: new Date(serverReceivedAtMs).toISOString(),
    activityLatency,
  }
}

export function buildDaemonActivityRecord(msg, timing = {}) {
  const { agent_id, operation_id } = msg || {}
  const activity = normalizeDaemonActivityEvent(msg, timing)
  if (msg.tool === '_text' && (msg.textPhase === 'close' || msg.textPhase === 'progress')) {
    activity.metadata.textPhase = msg.textPhase
  }
  return {
    type: 'activity',
    from: agent_id,
    to: agent_id,
    text: activity.text,
    metadata: operation_id
      ? { ...activity.metadata, client_operation_id: operation_id }
      : activity.metadata,
    unread: false,
    timestamp: activity.timestamp,
  }
}
