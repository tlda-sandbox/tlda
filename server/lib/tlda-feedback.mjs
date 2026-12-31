// tlda-feedback.mjs — push-channel subscription for document annotations.
//
// An agent calls `subscribe(query: "doc:<name>")` → the server writes a
// `document_monitor` row in the subscriptions table. When a new feedback shape
// (math-note, draw, highlight, etc.) appears in the doc's Yjs room, or when a
// ping signal fires, the server posts a fleet chat message from `fleet:tlda` to
// every subscribed agent. The message appears in the agent's context as a
// normal `<channel source="fleet">` system-reminder — same delivery path as
// user chat.
//
// The subscriptions TABLE is the only record of who is subscribed. This module
// keeps no second copy: it holds room listeners (a real resource that must be
// attached and detached) and reads the subscriber set from the store on every
// delivery. A module-level Set used to mirror the table, and the two drifted —
// a socket close dropped the in-memory entry while the row survived, so the
// agent kept believing it was subscribed while nothing was armed.

import { onShapeChange, onSignal, getRecord as defaultGetRecord } from './sync-rooms.mjs'
import {
  classifyGesture,
  formatCropBounds,
  formatDrawnAnnotation,
  formatHighlight,
  formatNote,
  getArrowBBox,
  getArrowEndpoints,
  getDrawShapeBBox,
  markedWords,
  getFrameBBox,
  getGeoBBox,
  getLineBBox,
  getTextBBox,
  isHiddenSystemShape,
  resolveHighlightMeta,
  shapePlainText,
} from '../../mcp-server/format-annotation.mjs'

const TLDA_FEEDBACK_FROM = 'fleet:tlda'
const DEFAULT_SETTLE_MS = 2000
const DEFAULT_HIGHLIGHT_SETTLE_MS = 8000
const DEFAULT_VOICE_SETTLE_MS = 250

/**
 * Map a user-facing project name (e.g. "bregman") to the sync-rooms docName
 * (e.g. "doc-bregman"). Callers pass the project name; internally we always
 * operate on the prefixed name to match sync-rooms / viewer conventions.
 */
function toRoomName(projectName) {
  return projectName.startsWith('doc-') ? projectName : `doc-${projectName}`
}

function toDisplayName(docName) {
  return docName.startsWith('doc-') ? docName.slice(4) : docName
}

/** @type {Map<string, { unsubShape: Function, unsubSignal: Function }>} */
const activeListeners = new Map()
/** @type {Map<string, Map<string, { timer: ReturnType<typeof setTimeout>, seq: number }>>} */
const pendingTimers = new Map()
/** @type {Map<string, Map<string, string>>} */
const emittedFingerprints = new Map()

/**
 * Injected once at server startup. `listDocSubscriptions()` returns the durable
 * `document_monitor` rows as `{ owner, doc }`; `deliverChat` runs the full
 * share + addUnread + broadcast pipeline.
 * @type {{
 *   listDocSubscriptions: () => { owner: string, doc: string }[],
 *   deliverChat: Function,
 *   findAgent: Function,
 *   getRecord: Function,
 *   canReadDoc: Function,
 *   describeShape: Function | null,
 *   settleMs: number,
 *   highlightSettleMs: number,
 *   voiceSettleMs: number,
 * } | null}
 */
let store = null

export function configure({
  listDocSubscriptions,
  deliverChat,
  findAgent,
  getRecord = defaultGetRecord,
  canReadDoc = () => true,
  describeShape = null,
  settleMs = DEFAULT_SETTLE_MS,
  highlightSettleMs = DEFAULT_HIGHLIGHT_SETTLE_MS,
  voiceSettleMs = DEFAULT_VOICE_SETTLE_MS,
}) {
  if (typeof listDocSubscriptions !== 'function') throw new Error('listDocSubscriptions required')
  if (typeof deliverChat !== 'function') throw new Error('deliverChat required')
  if (typeof findAgent !== 'function') throw new Error('findAgent required')
  store = {
    listDocSubscriptions,
    deliverChat,
    findAgent,
    getRecord,
    canReadDoc,
    describeShape,
    settleMs,
    highlightSettleMs,
    voiceSettleMs,
  }
}

/** Feedback shape types that get reported as drawn marks */
const DRAW_TYPES = new Set(['draw', 'highlight', 'arrow', 'geo', 'text', 'line', 'frame'])

function getDocMap(root, docName) {
  let m = root.get(docName)
  if (!m) {
    m = new Map()
    root.set(docName, m)
  }
  return m
}

function clearPendingShape(docName, shapeId) {
  const docTimers = pendingTimers.get(docName)
  if (!docTimers) return
  const entry = docTimers.get(shapeId)
  if (entry) clearTimeout(entry.timer)
  docTimers.delete(shapeId)
}

function clearDocState(docName) {
  const docTimers = pendingTimers.get(docName)
  if (docTimers) {
    for (const entry of docTimers.values()) clearTimeout(entry.timer)
    pendingTimers.delete(docName)
  }
  emittedFingerprints.delete(docName)
}

function completionDelay(shape) {
  if (isHiddenSystemShape(shape)) return null
  const sType = shape.type
  if (sType === 'math-note') {
    const noteText = shapePlainText(shape.props).trim()
    if (!noteText) return null
    // Skip agent-authored notes (convention: start with "Claude:" or mention Todd)
    if (noteText.startsWith('Claude:') || /Todd/.test(noteText)) return null
    return store.settleMs
  }
  if (!DRAW_TYPES.has(sType)) return null

  if (sType === 'highlight') {
    if (shape.props?.isComplete === false) return null
    const comments = Array.isArray(shape.meta?.voiceComments)
      ? shape.meta.voiceComments.filter(c => typeof c?.text === 'string' && c.text.trim())
      : []
    if (comments.length > 0) return store.voiceSettleMs
    const hlMeta = resolveHighlightMeta(shape.meta)
    if (hlMeta.highlightedText || hlMeta.highlightText || shape.meta?.unresolved === true) {
      return store.highlightSettleMs
    }
    return null
  }
  if (sType === 'draw') {
    if (shape.props?.isComplete === false) return null
    return getDrawShapeBBox(shape) ? store.settleMs : null
  }
  if (sType === 'arrow') {
    return getArrowEndpoints(shape) ? store.settleMs : null
  }
  if (sType === 'text') {
    return shapePlainText(shape.props).trim() ? store.settleMs : null
  }
  if (sType === 'geo') return getGeoBBox(shape) ? store.settleMs : null
  if (sType === 'line') return getLineBBox(shape) ? store.settleMs : null
  if (sType === 'frame') return getFrameBBox(shape) ? store.settleMs : null
  return null
}

function buildAnnotation(shape, described = null) {
  const sType = shape.type
  const color = shape.props?.color || (sType === 'highlight' ? 'yellow' : 'black')
  const anchor = shape.meta?.sourceAnchor && shape.meta.sourceAnchor.anchored !== false ? shape.meta.sourceAnchor : null
  const deckSlide = shape.meta?.deckSlide || null

  if (sType === 'math-note') {
    const text = shapePlainText(shape.props).trim()
    const sortLine = described?.sourceLine ?? (Number.isFinite(Number(anchor?.line)) ? Number(anchor.line) : null)
    const sourceFile = described?.sourceFile ?? (anchor?.file || null)
    const choices = Array.isArray(shape.props?.choices) ? shape.props.choices : null
    const selectedChoice = Number.isInteger(shape.props?.selectedChoice) ? shape.props.selectedChoice : null
    const ann = {
      id: shape.id,
      annotationType: 'note',
      shapeType: 'note',
      color,
      sortLine,
      page: described?.page ?? null,
      sourceFile,
      text,
      choices,
      selectedChoice,
      voiceNote: shape.meta?.voiceNote === true,
    }
    const fingerprint = JSON.stringify({
      type: 'note',
      text,
      sortLine,
      sourceFile,
      choices,
      selectedChoice,
      voiceNote: ann.voiceNote,
    })
    return { ann, fingerprint, formatted: formatNote(ann), extraMetadata: { shape_id: shape.id, shape_type: sType, ...(ann.voiceNote ? { voice_note: true } : {}) } }
  }

  if (sType === 'highlight') {
    const hlMeta = resolveHighlightMeta(shape.meta)
    const voiceComments = Array.isArray(shape.meta?.voiceComments)
      ? shape.meta.voiceComments
        .filter(c => typeof c?.text === 'string' && c.text.trim())
        .map(c => ({ author: c.author || 'Voice', text: c.text.trim(), ...(Array.isArray(c.passages) && c.passages.length > 1 ? { passages: c.passages } : {}) }))
      : []
    const bbox = getDrawShapeBBox(shape)
    const crop = formatCropBounds(bbox)
    const ann = {
      id: shape.id,
      annotationType: 'highlight',
      shapeType: 'highlighter',
      color,
      deckSlide,
      sortLine: described?.sourceLine ?? hlMeta.sourceLine,
      page: described?.page ?? null,
      sourceFile: described?.sourceFile ?? hlMeta.sourceFile,
      highlightText: hlMeta.highlightText,
      highlightedText: hlMeta.highlightedText || hlMeta.highlightText,
      sourceDetached: hlMeta.sourceDetached,
      voiceComments,
      crop,
      bbox,
    }
    const fingerprint = JSON.stringify({
      type: 'highlight',
      sortLine: ann.sortLine,
      sourceFile: ann.sourceFile,
      highlightText: typeof ann.highlightText === 'string' ? ann.highlightText.trim() : ann.highlightText,
      highlightedText: typeof ann.highlightedText === 'string' ? ann.highlightedText.trim() : ann.highlightedText,
      sourceDetached: ann.sourceDetached,
      voiceComments,
    })
    let formatted = formatHighlight(ann)
    if (shape.meta?.unresolved === true && !ann.highlightedText) formatted += '\n  [unresolved]'
    return {
      ann,
      fingerprint,
      formatted,
      extraMetadata: {
        shape_id: shape.id,
        shape_type: sType,
        ...(voiceComments.length ? { has_voice_comment: true } : {}),
        ...(crop ? { crop } : {}),
      },
    }
  }

  const bbox = sType === 'draw' ? getDrawShapeBBox(shape)
    : sType === 'arrow' ? getArrowBBox(shape)
    : sType === 'geo' ? getGeoBBox(shape)
    : sType === 'text' ? getTextBBox(shape)
    : sType === 'line' ? getLineBBox(shape)
    : sType === 'frame' ? getFrameBBox(shape)
    : null
  const crop = formatCropBounds(bbox)
  const endpoints = sType === 'arrow' ? getArrowEndpoints(shape) : null
  const label = sType === 'frame'
    ? (typeof shape.props?.name === 'string' ? shape.props.name : '')
    : (sType === 'arrow' || sType === 'geo' ? shapePlainText(shape.props) : '')
  const text = sType === 'text' ? shapePlainText(shape.props).trim() : null
  const gesture = sType === 'draw' && bbox ? classifyGesture(bbox, shape) : null
  const transcription = shape.meta?.transcription || null
  const sourceLine = described?.sourceLine ?? (Number.isFinite(Number(anchor?.line)) ? Number(anchor.line) : null)
  const sourceFile = described?.sourceFile ?? (anchor?.file || null)
  const ann = {
    id: shape.id,
    annotationType: sType,
    shapeType: sType === 'draw' ? 'pen' : sType,
    color,
    deckSlide,
    sortLine: sourceLine,
    page: described?.page ?? null,
    sourceFile,
    label: label || null,
    text,
    gesture,
    words: markedWords(shape),
    transcription,
    rendered: described?.rendered ?? (typeof shape.meta?.rendered === 'string' ? shape.meta.rendered : ''),
    lines: described?.lines ?? null,
    startPage: described?.startPage ?? null,
    endPage: described?.endPage ?? null,
    startLines: described?.startLines ?? (Array.isArray(shape.meta?.startLines) ? shape.meta.startLines : null),
    endLines: described?.endLines ?? (Array.isArray(shape.meta?.endLines) ? shape.meta.endLines : null),
    startBound: shape.props?.start?.boundShapeId || null,
    endBound: shape.props?.end?.boundShapeId || null,
    endpoints,
    bbox,
    crop,
  }
  const fingerprint = JSON.stringify({
    type: ann.annotationType,
    sortLine: ann.sortLine,
    sourceFile: ann.sourceFile,
    label: ann.label,
    text: ann.text,
    gesture: ann.gesture,
    words: ann.words,
    transcription: ann.transcription,
    rendered: ann.rendered,
    startLines: ann.startLines,
    endLines: ann.endLines,
    startBound: ann.startBound,
    endBound: ann.endBound,
    crop: ann.crop,
  })
  return {
    ann,
    fingerprint,
    formatted: formatDrawnAnnotation(ann),
    extraMetadata: { shape_id: shape.id, shape_type: sType, ...(crop ? { crop } : {}) },
  }
}

/**
 * Attach sync-room listeners for a doc. Idempotent — the listeners stay up for
 * as long as the doc has at least one persisted subscriber, and are released
 * only by `unsubscribe`.
 *
 * @param {string} docName
 */
function ensureListeners(docName) {
  if (activeListeners.has(docName)) return
  if (!store) throw new Error('tlda-feedback used before configure()')

  const displayName = toDisplayName(docName)

  const send = async (text, extraMetadata = {}) => {
    const recipients = await deliverySubscribers(displayName)
    let delivered = 0
    for (const agent of recipients) {
      try {
        store.deliverChat({
          from: TLDA_FEEDBACK_FROM,
          to: agent,
          text,
          metadata: { source: 'tlda-feedback', doc: displayName, ...extraMetadata },
        })
        delivered++
      } catch (e) {
        console.error(`[tlda-feedback] deliver failed: ${e.message}`)
      }
    }
    return delivered
  }

  const scheduleShape = (shape, delayMs) => {
    const docTimers = getDocMap(pendingTimers, docName)
    const prior = docTimers.get(shape.id)
    if (prior) clearTimeout(prior.timer)
    const seq = (prior?.seq || 0) + 1
    const timer = setTimeout(() => {
      void (async () => {
        const current = pendingTimers.get(docName)?.get(shape.id)
        if (!current || current.seq !== seq) return
        pendingTimers.get(docName).delete(shape.id)
        if (!activeListeners.has(docName)) return
        let latest = shape
        if (typeof store.getRecord === 'function') {
          try {
            const fetched = await store.getRecord(docName, shape.id)
            if (!fetched) return
            if (fetched.typeName === 'shape') latest = fetched
          } catch (e) {
            // Best-effort refresh from live room; fall back to the captured shape snapshot on transient read failure.
            console.warn(`[tlda-feedback] failed to refresh ${docName}/${shape.id} before emit: ${e?.message || e}`)
          }
        }
        if (completionDelay(latest) === null) return
        let described = null
        if (typeof store.describeShape === 'function') {
          try {
            described = await store.describeShape(docName, latest)
          } catch (e) {
            // Enrichment is optional; still deliver the user's completed mark and verbatim speech.
            console.warn(`[tlda-feedback] failed to describe ${docName}/${latest.id}: ${e?.message || e}`)
          }
        }
        const { fingerprint, formatted, extraMetadata } = buildAnnotation(latest, described)
        const seen = getDocMap(emittedFingerprints, docName)
        if (seen.get(latest.id) === fingerprint) return
        const delivered = await send(`[tlda feedback] ${displayName} (${latest.id})\n${formatted}`, extraMetadata)
        if (delivered > 0) seen.set(latest.id, fingerprint)
      })()
    }, delayMs)
    timer.unref?.()
    docTimers.set(shape.id, { timer, seq })
  }

  const unsubShape = onShapeChange(docName, (event) => {
    if (!event.changes) return
    for (const change of event.changes) {
      if (change.action === 'delete') {
        clearPendingShape(docName, change.id)
        emittedFingerprints.get(docName)?.delete(change.id)
        continue
      }
      if (change.action !== 'create' && change.action !== 'update') continue
      void (async () => {
        let shape = change.state?.typeName === 'shape' ? change.state : null
        if (!shape && typeof store.getRecord === 'function') {
          try {
            shape = await store.getRecord(docName, change.id)
          } catch (e) {
            // Room may have closed/disposed mid-event; skip rather than crashing the listener.
            console.warn(`[tlda-feedback] failed to load ${docName}/${change.id} after ${change.action}: ${e?.message || e}`)
            return
          }
        }
        if (!shape || shape.typeName !== 'shape') return
        const delayMs = completionDelay(shape)
        if (delayMs === null) {
          clearPendingShape(docName, shape.id)
          return
        }
        scheduleShape(shape, delayMs)
      })()
    }
  })

  const unsubSignal = onSignal(docName, (signal) => {
    if (signal.key === 'signal:ping') {
      void send(`[tlda feedback] Ping on ${displayName}!`, { signal: 'ping' })
    } else if (signal.key === 'signal:build-progress') {
      const data = signal.value || {}
      if (data.phase === 'done') {
        void send(
          `[writing checkpoint] Build complete for ${displayName}. Before moving on, check your recent edits:\n` +
          `1. WALKING — re-read as a first-time reader. Can you walk through it, or do you stop and climb?\n` +
          `2. CHUNKS — can you name what each paragraph/block does in one phrase?\n` +
          `3. LAYOUT — are related equations in the same display? Would a reader scroll back?\n` +
          `4. PENCIL — would the reader consider reaching for a pencil?\n` +
          `5. BORING — if Skip corrects this, will it be for an interesting reason or a boring one?`,
          { signal: 'writing-checkpoint', build_elapsed: data.detail }
        )
      }
    }
  })

  activeListeners.set(docName, { unsubShape, unsubSignal })
}

function releaseListeners(docName) {
  const listeners = activeListeners.get(docName)
  if (!listeners) return
  try { listeners.unsubShape() } catch {}
  try { listeners.unsubSignal() } catch {}
  activeListeners.delete(docName)
  clearDocState(docName)
}

/**
 * Arm room listeners for a doc that has a persisted subscription. Call after
 * the durable row is written — the subscriber set is read from the store, so a
 * row that does not exist yet delivers to nobody.
 * @param {string} projectName
 * @returns {{ ok: true }}
 */
export function arm(projectName) {
  if (!projectName) throw new Error('missing projectName')
  ensureListeners(toRoomName(projectName))
  return { ok: true }
}

/**
 * Release a doc's room listeners once its last persisted subscription is gone.
 * Call after the durable row is marked ended.
 * @param {string} projectName
 * @returns {{ ok: true }}
 */
export async function releaseIfUnsubscribed(projectName) {
  if (!projectName) return { ok: true }
  if ((await subscribers(projectName)).length === 0) releaseListeners(toRoomName(projectName))
  return { ok: true }
}

/**
 * Arm every doc that has a persisted subscription. Called once at startup so a
 * server restart brings the listeners back with the rows that outlived it.
 * @returns {number} number of docs armed
 */
export async function armPersisted() {
  if (!store) throw new Error('tlda-feedback used before configure()')
  const docs = new Set((await store.listDocSubscriptions()).map(row => row.doc))
  for (const doc of docs) ensureListeners(toRoomName(doc))
  return docs.size
}

/**
 * Get all agent IDs subscribed to a given project, from the durable table.
 * @param {string} projectName
 * @returns {string[]}
 */
export async function subscribers(projectName) {
  if (!store) return []
  const display = toDisplayName(toRoomName(projectName))
  return [...new Set(
    (await store.listDocSubscriptions())
      .filter(row => row.doc === display)
      .map(row => row.owner)
  )]
}

// Passive document broadcasts do not wake a sleeping subscriber. Keep the
// durable subscription (and its room listener) so delivery resumes on wake.
// Direct chat and task delivery never consult this selection.
export async function deliverySubscribers(projectName) {
  const display = toDisplayName(toRoomName(projectName))
  const ids = await subscribers(display)
  const agents = await Promise.all(ids.map(id => store.findAgent(id)))
  const eligible = []
  for (const agent of agents) {
    if (!agent || agent.dead) continue
    if (!agent.human && agent.runtime_status?.status === 'hibernating') continue
    if (typeof store.canReadDoc === 'function' && !(await store.canReadDoc(display, agent))) continue
    eligible.push(agent.id)
  }
  return eligible
}
