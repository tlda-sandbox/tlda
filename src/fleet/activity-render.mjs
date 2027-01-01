// activity-render.mjs — Standalone activity card renderer.
//
// Extracted from activity.mjs for use in tldraw FleetChatShape
// without module-global dependencies.
//
// Usage:
//   import { renderActivityGroup } from './activity-render.mjs'
//   const html = renderActivityGroup(group, ctx)
//
// ctx = {
//   agentLabel:      (id) => string,
//   getNickClass:    (id) => string,
//   getAgents:       () => agents[],
//   renderMarkdown:  (escapedHtml) => html,
//   highlightSyntax: (code, lang) => html,
//   langFromFilePath: (path) => string,
//   preambleMacros:  Record<string, string> — KaTeX macros from current doc
// }

import katex from 'katex'
import { agentNameHtml, attachmentTokenHtml, resolveInlineAttachments } from './chat-render.mjs'
import { normalizePrettyResult } from '../../shared/activity-pretty-result.mjs'
import { isDelegationHelpCall } from '../../shared/activity-tool-classification.mjs'
import { delegateHelpMarkdown } from '../../shared/spawn-model-validation.mjs'
import { normalizeChatDisplayMathDelimiters } from '../../shared/chat-math-normalize.mjs'
import { formatShellCommand } from './format-shell-command.mjs'
import { foldsPast, foldsPastText } from '../../shared/chat-fold.mjs'
import { historyNow } from '../historyClock.ts'
import { isFullyMarked } from '../../shared/terminal-system-markers.mjs'
import { log } from '../logger.ts'

// --- Pure helpers (copied from utils.mjs) ---

// Element ids for rendered cards, derived from what the card contains rather
// than drawn at random.
//
// These strings are written into the chat panel with `dangerouslySetInnerHTML`,
// and React only touches the DOM when the string it is handed differs from the
// last one. A random id made every re-render differ, so any render that missed
// the group cache destroyed and rebuilt the row's subtree — discarding the
// activity card, its expand state and its mount stamp — while the content it
// displayed was identical.
//
// Nothing looks these ids up: no `getElementById`, no `for=`, and the fold
// toggle finds its own card with `closest()`. They only have to be stable and
// distinct between different cards.
function stableId(prefix, ...parts) {
  let hash = 0x811c9dc5
  const source = parts.join('\u0000')
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${prefix}-${hash.toString(36).padStart(6, '0').slice(-6)}`
}

export function esc(s) {
  if (s == null) return ''
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}

function copySourceTemplate(text) {
  return `<template class="code-block-copy-source">${esc(text)}</template>`
}

// --- Constants ---

// The activity noise list lives in shared/activity-tool-classification.mjs and
// is applied at extraction, in the daemon. Two copies of it stood here for the
// renderer to consult and NOTHING consulted them -- so the one a reader found
// first was the one that could never be right. Deleted rather than corrected.


// --- Pretty-print tool results ---

const MARKDOWN_PRETTY_TOOLS = new Set([
  'inbox',
  'tlda/inbox',
  'mcp/tlda/inbox',
  'mcp__tlda__inbox',
])

function normalizedToolName(toolName) {
  return String(toolName || '').toLowerCase().replace(/^mcp__/, 'mcp/').replace(/__/g, '/')
}

const SEMANTIC_RANGE_KEYS = new Set([
  'since', 'after', 'before', 'until', 'page', 'page_size', 'pageSize', 'limit',
  'cursor', 'nextCursor', 'context', 'context_before', 'context_after',
])

function stableSemanticJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableSemanticJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableSemanticJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

// The fleet's own thread and search reads, by exact name: Muse's `web_search`
// and the hosted `document_search` are not fleet chat searches.
function semanticOperationKind(toolName) {
  const tool = normalizedToolName(toolName)
  if (/(^|\/)thread$/.test(tool)) return 'thread'
  if (/(^|\/)search$/.test(tool) && !/web/.test(tool)) return 'search'
  return ''
}

export function semanticOperationDescriptor(toolName, input, arg, ts, caller = '') {
  const kind = semanticOperationKind(toolName)
  if (!kind) return null
  const rawInput = input && typeof input === 'object' ? input : {}
  const view = {}
  const inspected = {}
  for (const [key, value] of Object.entries(rawInput)) {
    if (key.startsWith('_semantic')) continue
    if (SEMANTIC_RANGE_KEYS.has(key)) inspected[key] = value
    else view[key] = value
  }
  const argText = String(arg || rawInput.query || rawInput.filter || '')
  const query = String(rawInput.query || rawInput.q || (kind === 'search' ? argText : '') || '')
  const filterExpression = String(rawInput.filter || rawInput.filterExpression || (kind === 'thread' ? argText : '') || '')
  const semanticIdentity = {
    kind,
    caller,
    query,
    filterExpression,
    agent: rawInput.agent || rawInput.from || rawInput.to || '',
    role: rawInput.role || '',
    type: rawInput.type || rawInput.eventType || '',
    types: rawInput.types || '',
    task_id: rawInput.task_id || rawInput.task || '',
    project: rawInput.project || rawInput.currentProject || '',
    view,
  }
  return {
    descriptorShape: 'SemanticChatOperationDescriptor',
    kind,
    // The query text remains the recorded call. `caller` is the lexical
    // environment in which the card must evaluate `me` when it is reopened.
    caller,
    tool: toolName || '',
    arg: argText,
    query,
    filterExpression,
    view: Array.isArray(rawInput._semanticInspectedPages)
      ? { ...view, _semanticInspectedPages: rawInput._semanticInspectedPages }
      : view,
    inspected,
    semanticKey: stableSemanticJson(semanticIdentity),
    generatedAt: ts || null,
  }
}

function toolFailed(item) {
  return Boolean(item._toolResult?.error) || item._toolStatus === 'error'
}

function mergeSemanticInspected(host, item) {
  const pages = host._semanticInspectedPages || []
  const desc = semanticOperationDescriptor(item._toolName, item._toolInput, item._toolArg, item.timestamp, item.from)
  if (desc) pages.push({ ...desc.inspected, generatedAt: desc.generatedAt })
  host._semanticInspectedPages = pages
  host._toolInput = { ...(host._toolInput || {}), _semanticInspectedPages: pages }
  host._semanticMergedCount = (host._semanticMergedCount || 1) + 1
}

function mergePrettyResultOntoHost(host, item) {
  if (!item._prettyResult) return
  if (!host._prettyResult) host._prettyResult = item._prettyResult
}

const READ_IMAGE_TOOL_RE = /^(?:read|read_file|view_file|view_image)$/i
const READ_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i

function isReadToolName(toolName) {
  return READ_IMAGE_TOOL_RE.test(String(toolName || '').trim())
}

function readToolPathOf(item) {
  const input = item?._toolInput && typeof item._toolInput === 'object' ? item._toolInput : null
  const candidates = [
    input?.file_path,
    input?.path,
    input?.Path,
    input?.AbsolutePath,
    input?.image_path,
    item?._toolArg,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim()
  }
  return ''
}

function isSafeUploadedImageUrl(url) {
  const raw = String(url || '').trim()
  if (!raw) return false
  return /^https?:\/\//i.test(raw) || /^\/api\/(?:file\?|files\/)/i.test(raw)
}

function isPreviewableImageAttachment(att) {
  if (!att || att.broken) return false
  if (!isSafeUploadedImageUrl(att.url)) return false
  if (typeof att.mimeType === 'string' && /^image\/(?:png|jpe?g|webp|gif)$/i.test(att.mimeType)) return true
  return READ_IMAGE_EXT_RE.test(String(att.name || att.path || ''))
}

function readImageAttachmentsOf(item) {
  if (!isReadToolName(item?._toolName)) return []
  if (!Array.isArray(item?._inlineAttachments) || !item._inlineAttachments.length) return []
  const seen = new Set()
  const out = []
  for (const att of item._inlineAttachments) {
    if (!isPreviewableImageAttachment(att)) continue
    const dedupKey = att.url || att.sha256 || att.path
    if (dedupKey && seen.has(dedupKey)) continue
    if (dedupKey) seen.add(dedupKey)
    out.push(att)
  }
  if (out.length > 1 && Array.isArray(item?._mergedArgs) && item._mergedArgs.length > 1) {
    const orderIndex = att => {
      const p = String(att?.path || '')
      const exact = item._mergedArgs.indexOf(p)
      if (exact >= 0) return exact
      const name = String(att?.name || p.split('/').pop() || '')
      const byBase = item._mergedArgs.findIndex(arg => String(arg || '').split('/').pop() === name)
      return byBase >= 0 ? byBase : item._mergedArgs.length
    }
    out.sort((a, b) => orderIndex(a) - orderIndex(b))
  }
  return out
}

function isImageReadItem(item) {
  if (!isReadToolName(item?._toolName)) return false
  if (readImageAttachmentsOf(item).length > 0) return true
  return READ_IMAGE_EXT_RE.test(readToolPathOf(item))
}

function mergeInlineAttachmentsOntoHost(host, item) {
  if (toolFailed(item)) return
  if (!Array.isArray(item?._inlineAttachments) || !item._inlineAttachments.length) return
  const existing = Array.isArray(host._inlineAttachments) ? host._inlineAttachments : []
  const seen = new Set(existing.map(a => a?.url || a?.sha256 || a?.path).filter(Boolean))
  const added = item._inlineAttachments.filter(a => {
    if (!a) return false
    const key = a.url || a.sha256 || a.path
    if (key && seen.has(key)) return false
    if (key) seen.add(key)
    return true
  })
  if (added.length) host._inlineAttachments = [...existing, ...added]
}

function renderReadImagePreviews(item, foldId, failed) {
  if (failed) return ''
  const images = readImageAttachmentsOf(item)
  if (!images.length) return ''
  const showCaptions = images.length > 1
  const blockId = `read-img:${foldId ?? ''}`
  const cards = images.map(att => {
    const label = String(att.label || att.name || (att.path ? att.path.split('/').pop() : '') || 'image')
    const captionHtml = showCaptions
      ? `<figcaption class="tool-read-image-caption" title="${esc(label)}">${esc(label)}</figcaption>`
      : ''
    return `<figure class="tool-read-image-item"><img class="chat-image tool-read-image" src="${esc(att.url)}" alt="${esc(label)}" title="${esc(label)}" decoding="async">${captionHtml}</figure>`
  }).join('')
  return `<div class="tool-read-images" data-block-id="${esc(blockId)}" data-read-image-count="${images.length}">${cards}</div>`
}

function renderSemanticOperationResult(toolName, text, ctx, input, ts, arg = '', caller = '') {
  const kind = semanticOperationKind(toolName)
  const descriptor = semanticOperationDescriptor(toolName, input, arg, ts, caller)
  if (!descriptor) return null
  const json = esc(JSON.stringify(descriptor))
  const key = esc(descriptor.semanticKey)
  // A thread is drawn as the thread visualization and nothing else. Both come
  // from the same database and draw the same thing. The search card's shell --
  // its open/collapse button and its "inspected" line -- was never part of that
  // picture, so the mount point is bare and renderThreadRows draws the card. The
  // one control the picture lacked is the floating collapse the view puts in the
  // left gutter.
  if (kind === 'thread') {
    return `<div class="semantic-operation-body" data-semantic-key="${key}" data-semantic-operation="${json}"></div>`
  }
  // No expand control. A search card shows every result it has: the clipped
  // preview it used to expand FROM was deleted in b1c3c8a7b, because the results
  // are already truncated -- and the button outlived its mechanism by two days,
  // doing nothing but relabelling itself.
  //
  // The controls for there being MORE are inside the view and are each already
  // conditional on having something to reveal: the per-group "Show N more" when
  // a group exceeds its initial limit, and "More" when the server has another
  // page.
  return `<div class="semantic-chat-operation semantic-search-operation" data-semantic-key="${key}">
    <div class="semantic-operation-body" data-semantic-key="${key}" data-semantic-operation="${json}"></div>
  </div>`
}

function renderPrettyResult(toolName, text, ctx, input, ts, arg = '', attachments, failed = false) {
  text = normalizePrettyResult(text)
  const tool = normalizedToolName(toolName)
  if (tool.includes('screenshot')) {
    return renderScreenshotResult(text)
  }
  if (isScheduleTimerTool(toolName)) {
    return renderScheduleResult(text, input, ts)
  }
  if (tool === 'view' || tool.endsWith('/view')) {
    return renderViewResult(toolName, text, ctx, attachments)
  }
  if (MARKDOWN_PRETTY_TOOLS.has(tool)) {
    return renderMarkdownPrettyResult(toolName, text, ctx)
  }
  // The choices are the whole answer and stay visible in full.
  if (isDelegationHelpCall(toolName, input)) {
    const choices = failed ? null : delegateHelpMarkdown(text)
    return renderMarkdownBlock(choices ? '' : 'delegation choices', choices ?? text, ctx, { fold: false })
  }
  if (input?._unknownCodexToolKind) {
    recordUnknownCodexToolKind(input._unknownCodexToolKind)
    return renderMarkdownPrettyResult(toolName, text, ctx)
  }
  // esc() first, like every other renderMarkdown call site: the renderer takes
  // escaped input (see this file's header), and this path alone handed it raw
  // tool output -- so a result containing markup was the one surface that could
  // put it into the page.
  const md = ctx.renderMarkdown ? ctx.renderMarkdown(esc(text)) : esc(text)
  return `<div class="tool-pretty-result">${md}</div>`
}

const UNKNOWN_KIND_TELEMETRY_LIMIT = 32
const reportedUnknownCodexToolKinds = new Set()
let reportedUnknownCodexToolOverflow = false

function recordUnknownCodexToolKind(kind) {
  const name = String(kind || '').trim() || 'unknown'
  if (reportedUnknownCodexToolKinds.has(name)) return
  if (reportedUnknownCodexToolKinds.size >= UNKNOWN_KIND_TELEMETRY_LIMIT) {
    if (!reportedUnknownCodexToolOverflow) {
      reportedUnknownCodexToolOverflow = true
      log.metric('activity-render', 'unknown Codex tool kind limit reached', {
        unknownKindCount: reportedUnknownCodexToolKinds.size,
        limit: UNKNOWN_KIND_TELEMETRY_LIMIT,
      })
    }
    return
  }
  reportedUnknownCodexToolKinds.add(name)
  log.metric('activity-render', 'unknown Codex tool kind rendered', {
    kind: name,
    unknownKindCount: reportedUnknownCodexToolKinds.size,
    limit: UNKNOWN_KIND_TELEMETRY_LIMIT,
  })
}

function renderMarkdownPrettyResult(toolName, text, ctx) {
  return renderMarkdownBlock(humanizeToolName(toolName), text, ctx)
}

// The mount point for the chat's one collapse control -- the floating
// `.semantic-operation-collapse` the thread card and the delegate card use
// (FleetChatShape.tsx useFloatingCollapse). It rides the fold's left edge at
// the viewport's middle, so a fold opened onto something long can still be
// closed from wherever the reader has scrolled to. The shell is empty here;
// FleetChatShape mounts the button into it and shows it only while the fold
// is open. `kind` names how that fold closes.
export function foldCollapseShell(kind) {
  return `<div class="semantic-operation-expanded-shell fold-collapse-shell" data-fold-kind="${kind}"></div>`
}

// A block of markdown under a tool line, folded to a few lines with the
// existing "N lines — show all" control when it is long.
function renderMarkdownBlock(label, text, ctx, { fold = true } = {}) {
  const lines = String(text || '').split('\n')
  const h = ctx?.foldHeights?.toolMarkdown ?? 12
  const shouldFold = fold && foldsPast(lines.length, h)
  const maxH = shouldFold ? `max-height:${(h * 1.4).toFixed(1)}em;` : ''
  const foldStyle = shouldFold ? ` style="${maxH}"` : ''
  const foldCls = shouldFold ? ' code-collapsed' : ''
  const toggleHtml = shouldFold
    ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.fold-body');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
    : ''
  const md = ctx.renderMarkdown ? ctx.renderMarkdown(esc(text)) : esc(text)
  const header = label || toggleHtml ? `<div class="code-block-header"><span class="code-block-lang">${esc(label)}</span>${toggleHtml}</div>` : ''
  return `<div class="tool-pretty-result tool-pretty-markdown code-block-wrap${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}
    ${header}
    <div class="pretty-msg-body fold-body${foldCls}"${foldStyle}>${md}</div>
  </div>`
}

// Format remaining ms-until-fire as "in Xm Ys" / "in Ys" / "fired". Shared shape
// with the chat-shape ticker that re-ticks the card each second.
/**
 * How long a wait has been going, as the only number worth showing for it.
 *
 * Not a count of polls: how often the harness checks is its business. A
 * person looks at this to know whether a thing is still going and for how
 * long.
 */
export function waitingElapsedLabel(sinceMs, nowMs = Date.now()) {
  const seconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

export function scheduleTimeLabel(fireAt, { quiet = false, nowMs = Date.now() } = {}) {
  const r = Math.ceil((fireAt - nowMs) / 1000)
  if (r <= 0) return 'fired'
  if (quiet) return 'scheduled'
  const min = Math.floor(r / 60)
  const sec = r % 60
  return min > 0 ? `in ${min}m ${sec}s` : `in ${sec}s`
}

export function timerCountdownLabel(untilMs, { quiet = false, nowMs = Date.now() } = {}) {
  const r = Math.max(0, Math.ceil((untilMs - nowMs) / 1000))
  if (quiet) return r <= 0 ? '0s' : 'scheduled'
  const mins = Math.floor(r / 60)
  const secs = r % 60
  return mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}s`
}

function isScheduleTimerTool(toolName) {
  const tool = normalizedToolName(toolName)
  return tool === 'schedulewakeup'
    || tool === 'schedule'
    || tool === 'timer'
    || tool.endsWith('/timer')
}

function formatTimerSpan(totalSeconds) {
  const sec = Math.max(0, Math.round(Number(totalSeconds) || 0))
  if (sec <= 0) return ''
  const hrs = Math.floor(sec / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  const rem = sec % 60
  if (hrs > 0) return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`
  if (mins > 0) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
  return `${rem}s`
}

function parseTimerLabelSeconds(label) {
  const s = String(label || '').trim().toLowerCase()
  if (!s) return 0
  let total = 0
  let matched = false
  for (const m of s.matchAll(/(\d+)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/g)) {
    const val = parseInt(m[1], 10)
    const unit = m[2][0]
    if (unit === 'h') total += val * 3600
    else if (unit === 'm') total += val * 60
    else total += val
    matched = true
  }
  return matched ? total : 0
}

function normalizeScheduleReason(text) {
  return String(text || '')
    .replace(/^\d+[hms](?:\s+\d+[ms])?\s*timer\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function scheduleReasonsCompatible(a, b) {
  const na = normalizeScheduleReason(a)
  const nb = normalizeScheduleReason(b)
  if (!na || !nb) return true
  if (na === nb) return true
  const minLen = Math.min(na.length, nb.length)
  if (minLen >= 18 && (na.startsWith(nb) || nb.startsWith(na))) return true
  return false
}

function parseEventEpochMs(ts) {
  if (ts == null) return 0
  const n = typeof ts === 'number'
    ? ts
    : /^\d+$/.test(String(ts)) ? Number(ts) : Date.parse(ts)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function isScheduleSettlementEvent(t) {
  if (!t || !isScheduleTimerTool(t._toolName)) return false
  const input = t._toolInput || {}
  const settledFlag = input.fired === true || input.cancelled === true || t._toolStatus === 'cancelled'
  if (!settledFlag) return false
  const hasScheduleSpec = Number(input.delaySeconds) > 0
    || Number(input.DurationSeconds) > 0
    || Number(input.seconds) > 0
    || Number(input.fireAt) > 0
    || Boolean(input.cron || input.CronExpression)
    || Number(input.every) > 0
  return !hasScheduleSpec
}

function isUnsettledOneShotSchedule(t) {
  if (!t || !isScheduleTimerTool(t._toolName) || t._scheduleSettled) return false
  const input = t._toolInput || {}
  if (input.fired === true || input.cancelled === true || t._toolStatus === 'cancelled') return false
  if (input.cron || input.CronExpression || Number(input.every) > 0) return false
  return Number(input.delaySeconds) > 0
    || Number(input.DurationSeconds) > 0
    || Number(input.seconds) > 0
    || Number(input.fireAt) > 0
    || /scheduled for [\d:]+/i.test(String(t._prettyResult || ''))
}

function canPairScheduleSetAndSettlement(host, settlement) {
  if (!isUnsettledOneShotSchedule(host) || !isScheduleSettlementEvent(settlement)) return false
  const hIn = host._toolInput || {}
  const sIn = settlement._toolInput || {}
  const hReason = hIn.reason || hIn.Prompt || hIn.message || ''
  const sReason = sIn.reason || sIn.Prompt || sIn.message || ''
  if (!scheduleReasonsCompatible(hReason, sReason)) return false
  const hDelay = Number(hIn.delaySeconds ?? hIn.DurationSeconds ?? hIn.seconds ?? 0)
  const sLabelSec = parseTimerLabelSeconds(sIn.label)
  if (hDelay > 0 && sLabelSec > 0 && Math.abs(hDelay - sLabelSec) <= 2) return true
  if (normalizeScheduleReason(hReason) && normalizeScheduleReason(sReason)) return true
  const sTs = parseEventEpochMs(settlement.timestamp)
  const hTs = parseEventEpochMs(host.timestamp)
  const fireAt = Number(hIn.fireAt) > 0 ? Number(hIn.fireAt) : (hTs && hDelay > 0 ? hTs + hDelay * 1000 : 0)
  if (sTs > 0 && fireAt > 0 && sTs >= hTs - 5000 && sTs <= fireAt + 120_000) return true
  return true
}

function applyScheduleSettlement(host, settlement) {
  const hIn = host._toolInput || {}
  const sIn = settlement._toolInput || {}
  const cancelled = sIn.cancelled === true
    || settlement._toolStatus === 'cancelled'
    || /\bcancell?ed\b/i.test(String(settlement._toolResult?.line || ''))
  const hReason = String(hIn.reason || hIn.Prompt || hIn.message || '').trim()
  const sReason = String(sIn.reason || sIn.Prompt || sIn.message || '').trim()
  const mergedReason = sReason.length > hReason.length ? sReason : (hReason || sReason)
  host._toolInput = {
    ...hIn,
    ...(mergedReason ? { reason: mergedReason } : {}),
    ...(sIn.label && !hIn.label ? { label: sIn.label } : {}),
    ...(cancelled ? { cancelled: true } : { fired: true }),
  }
  host._toolStatus = cancelled ? 'cancelled' : 'completed'
  host._scheduleSettled = true
  if (settlement._toolResult && !host._toolResult) host._toolResult = settlement._toolResult
}

function pairScheduleEventsInGroup(group) {
  const out = []
  for (const item of group) {
    if (isScheduleSettlementEvent(item)) {
      let paired = false
      for (let j = out.length - 1; j >= 0; j--) {
        if (canPairScheduleSetAndSettlement(out[j], item)) {
          applyScheduleSettlement(out[j], item)
          paired = true
          break
        }
      }
      if (paired) continue
    }
    out.push({ ...item })
  }
  return out
}

function extractScheduleInfo(text, input, ts, { status = null, result = null } = {}) {
  const safeText = String(text || '')
  const rawInput = input && typeof input === 'object' ? input : {}
  const reason = String(rawInput.reason || rawInput.Prompt || rawInput.message || '').trim()
  const label = String(rawInput.label || '').trim()
  const rawCond = rawInput.timerCondition ?? rawInput.TimerCondition
  const timerCondition = rawCond && String(rawCond) !== 'never' ? String(rawCond).trim() : ''

  const timeMatch = safeText.match(/scheduled for ([\d:]+)\s*\(in (\d+)s\)/)
  let fireTime = timeMatch ? timeMatch[1] : ''
  const rawDelay = rawInput.delaySeconds ?? rawInput.DurationSeconds ?? rawInput.seconds
  const delaySec = timeMatch
    ? parseInt(timeMatch[2], 10)
    : (Number.isFinite(Number(rawDelay)) && Number(rawDelay) > 0 ? Number(rawDelay) : parseTimerLabelSeconds(label))

  let fireAt = Number.isFinite(Number(rawInput.fireAt)) && Number(rawInput.fireAt) > 0
    ? Math.round(Number(rawInput.fireAt))
    : 0
  if (!fireAt && delaySec > 0 && !(rawInput.fired === true || rawInput.cancelled === true)) {
    const base = parseEventEpochMs(ts) || Date.now()
    fireAt = base + Math.round(delaySec * 1000)
  }
  if (!fireTime && fireAt > 0) {
    const d = new Date(fireAt)
    const pad = n => String(n).padStart(2, '0')
    fireTime = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }

  const cancelled = rawInput.cancelled === true
    || rawInput.cancel != null
    || status === 'cancelled'
    || /\bcancell?ed\b/i.test(String(result?.line || ''))
  const fired = !cancelled && rawInput.fired === true
  const cron = !fireAt && typeof (rawInput.cron ?? rawInput.CronExpression) === 'string' && String(rawInput.cron ?? rawInput.CronExpression).trim()
    ? String(rawInput.cron ?? rawInput.CronExpression).trim()
    : ''
  const everySec = !fireAt && !cron && Number.isFinite(Number(rawInput.every)) && Number(rawInput.every) > 0
    ? Number(rawInput.every)
    : 0

  // Omit redundant "2m timer:" label prefix when we already have clock time from
  // the paired set event, while keeping standalone notices readable.
  const showLabel = Boolean(label) && !fireTime && !reason.toLowerCase().startsWith(label.toLowerCase())
  const reasonParts = []
  if (showLabel) reasonParts.push(label)
  if (reason) reasonParts.push(reason)
  const reasonText = reasonParts.join(': ')
  const condHtml = timerCondition ? `<span class="schedule-at">(cancel on ${esc(timerCondition)})</span>` : ''

  let timeLabel
  let liveFireAt = 0
  if (cancelled) {
    timeLabel = 'cancelled'
  } else if (fired) {
    timeLabel = 'fired'
  } else if (fireAt > 0) {
    timeLabel = scheduleTimeLabel(fireAt)
    liveFireAt = fireAt
  } else if (cron) {
    timeLabel = `cron ${cron}`
  } else if (everySec > 0) {
    timeLabel = `every ${formatTimerSpan(everySec)}`
  } else {
    timeLabel = 'scheduled'
  }

  return {
    cancelled,
    fired,
    fireAt,
    liveFireAt,
    fireTime,
    delaySec,
    cron,
    everySec,
    timerCondition,
    condHtml,
    reasonText,
    timeLabel,
  }
}

function renderScheduleInnerHtml(info) {
  return `<span class="schedule-icon" aria-hidden="true">⏱</span>`
    + `<span class="schedule-time">${esc(info.timeLabel)}</span>`
    + (info.fireTime ? `<span class="schedule-at">@ ${esc(info.fireTime)}</span>` : '')
    + info.condHtml
    + (info.reasonText ? `<span class="schedule-reason">— ${esc(info.reasonText)}</span>` : '')
}

function renderScheduleResult(text, input, ts, { status = null, result = null } = {}) {
  const info = extractScheduleInfo(text, input, ts, { status, result })
  return `<div class="tool-pretty-result tool-pretty-schedule"${info.liveFireAt ? ` data-fire-at="${info.liveFireAt}"` : ''}>`
    + renderScheduleInnerHtml(info)
    + `</div>`
}

function isRenderableScheduleTool(t) {
  return Boolean(t && isScheduleTimerTool(t._toolName) && !toolFailed(t) && (t._prettyResult || t._toolInput))
}

function isQuietLoopCheckTool(t) {
  if (!t || toolFailed(t)) return false
  if (isScheduleTimerTool(t._toolName)) return false
  if (semanticOperationKind(t._toolName)) return false
  if (taskCallDescriptor(t)) return false
  if (isChecklistTool(t._toolName) || isInvokeSubagentTool(t._toolName)) return false
  const tnLower = (t._toolName || '').toLowerCase()
  if (tnLower === 'edit' || tnLower === 'write' || tnLower === 'notebookedit' || tnLower.endsWith('propose_edit') || tnLower.endsWith('apply_proposal')) {
    return false
  }
  if (t._toolInput?.old_string != null || t._toolInput?.new_string != null || t._toolInput?.content != null) {
    return false
  }
  return true
}

// Collapse consecutive timer/poll runs (>= 2 timers, with 0..2 quiet check
// calls between consecutive timers) into one expandable summary entry while
// preserving every individual tick inside the expandable drawer.
function groupTimerLoops(dedupedItems) {
  const out = []
  let i = 0
  while (i < dedupedItems.length) {
    if (!isRenderableScheduleTool(dedupedItems[i])) {
      out.push(dedupedItems[i])
      i++
      continue
    }
    const runItems = [dedupedItems[i]]
    const runTimers = [dedupedItems[i]]
    let cursor = i + 1
    while (cursor < dedupedItems.length) {
      if (isRenderableScheduleTool(dedupedItems[cursor])) {
        runItems.push(dedupedItems[cursor])
        runTimers.push(dedupedItems[cursor])
        cursor++
        continue
      }
      // Look ahead across up to 2 quiet check calls to see if another timer follows.
      let look = cursor
      let checks = 0
      while (look < dedupedItems.length && checks < 2 && isQuietLoopCheckTool(dedupedItems[look])) {
        look++
        checks++
      }
      if (checks > 0 && look < dedupedItems.length && isRenderableScheduleTool(dedupedItems[look])) {
        for (let k = cursor; k < look; k++) runItems.push(dedupedItems[k])
        runItems.push(dedupedItems[look])
        runTimers.push(dedupedItems[look])
        cursor = look + 1
        continue
      }
      break
    }
    if (runTimers.length >= 2) {
      out.push({ _scheduleLoop: true, items: runItems, timers: runTimers })
    } else {
      for (const item of runItems) out.push(item)
    }
    i = cursor
  }
  return out
}

// A view result is reader content: measured text plus captures referenced by
// uploaded fleet URLs in its own markdown, so it draws as the markdown card.
// One line is transport, not content: the daemon extracts a tool result's
// first image block to a box-local /tmp file and appends "image:<path>" to
// the text (the transport the screenshot card consumes). For a view result
// that path is dead -- its images arrive as the uploaded URLs -- so exactly
// that line is dropped, never other content.
function renderViewResult(toolName, text, ctx, attachments) {
  const cleaned = String(text || '')
    .split('\n')
    .filter(line => !/^image:\/tmp\/[^\s]+\.png\s*$/.test(line))
    .join('\n')
  const images = []
  const body = cleaned.split('\n').filter(line => {
    if (/^!\[[^\]]*\]\(image#\d+\)$/.test(line.trim())) { images.push(line); return false }
    return true
  }).join('\n')
  const pixels = images.length ? resolveInlineAttachments(images.join('\n\n'), attachments,
    ctx.renderMarkdown || (text => text)) : ''
  return (pixels ? `<div class="view-captures">${pixels}</div>` : '') + renderMarkdownPrettyResult(toolName, body, ctx)
}

function renderScreenshotResult(text) {
  // Extract saved image path (injected by daemon as "image:/tmp/tlda-ss-*.png")
  const pathMatch = text.match(/image:(\/tmp\/[^\s\n]+\.png)/i)
  if (pathMatch) {
    const imgPath = pathMatch[1]
    const src = `/api/file?path=${encodeURIComponent(imgPath)}`
    const label = text.split('\n')[0].trim() || 'Screenshot'
    return `<div class="tool-pretty-result tool-pretty-screenshot">
      <div class="pretty-result-header">${esc(label)}</div>
      <img class="chat-image" src="${esc(src)}" alt="${esc(label)}" onerror="this.style.display='none'">
    </div>`
  }
  // Screenshot failed or no image data
  const label = text.trim() || 'screenshot failed'
  return `<div class="tool-pretty-result tool-pretty-screenshot"><div class="pretty-result-header" style="opacity:0.5">${esc(label)}</div></div>`
}

// The range view, in rows. The unit is things, not messages, and two or three
// is enough -- one row is one thing, message or activity entry. Overridable per
// user; these are the defaults.
const THREAD_FRONT = 3
const THREAD_TAIL = 2

function threadCounts(ctx) {
  const front = Number(ctx?.threadRange?.front)
  const tail = Number(ctx?.threadRange?.tail)
  return {
    front: Number.isFinite(front) && front >= 0 ? front : THREAD_FRONT,
    tail: Number.isFinite(tail) && tail >= 0 ? tail : THREAD_TAIL,
  }
}

// One thread row. `msg` is an ordinary message ({ timestamp, from, to, body },
// plus `message`, the converted event whose attachments its {{att:N}} name),
// a tool-activity event ({ timestamp, activity }) whose `activity` is a
// renderActivityGroup item, or an unparsed blob ({ raw }).
function renderThreadMsg(msg, ctx) {
  const msgBlockKey = msg.message?._dbId ?? msg.activity?._dbId ?? msg.timestamp
  const blockAttr = msgBlockKey != null && msgBlockKey !== '' ? ` data-block-id="${esc(`tm:${msgBlockKey}`)}"` : ''
  if (msg.activity) {
    return `<div class="pretty-thread-activity"${blockAttr}>${renderActivityGroup([msg.activity], ctx)}</div>`
  }
  if (msg.raw != null) {
    const rawText = String(msg.raw)
    return `<div class="chat-line"${blockAttr}><div class="pretty-msg-body">${ctx.renderMarkdown ? ctx.renderMarkdown(esc(rawText)) : esc(rawText)}</div></div>`
  }
  const from = String(msg.from ?? '')
  const to = String(msg.to ?? '')
  const fromCls = ctx.getNickClass ? ctx.getNickClass(from) : 'chat-nick'
  const toCls = ctx.getNickClass ? ctx.getNickClass(to) : 'chat-nick'
  let shortTs = String(msg.timestamp ?? '').replace(/^\d+\/\d+\/\d+,?\s*/, '')
  // Extract shadow version hash if present (format: "time @hash")
  let verHtml = ''
  const verMatch = shortTs.match(/\s*@([a-f0-9]{7})$/)
  if (verMatch) {
    shortTs = shortTs.replace(/\s*@[a-f0-9]{7}$/, '')
    verHtml = ` <span class="pretty-ver">@${verMatch[1]}</span>`
  }
  const body = String(msg.body ?? '').trim()
  const bodyHtml = (ctx.renderMarkdown ? ctx.renderMarkdown(esc(body)) : esc(body))
    .replace(/\{\{att:(\d+)\}\}/g, (_, idx) => attachmentTokenHtml(msg.message, msg.message?._inlineAttachments, idx).html)
  const isFromUser = from === 'skip' || from === 'Skip'
  const userClass = isFromUser ? ' from-user' : ''
  return `<div class="chat-line${userClass}"${blockAttr} data-msg-from="${esc(from)}">
      <span class="chat-ts">${esc(shortTs)}${verHtml}</span>
      <span class="chat-nick ${fromCls}">${agentNameHtml(from)}</span>
      <span class="chat-arrow">→</span>
      <span class="chat-nick ${toCls}">${agentNameHtml(to)}</span>
      <div class="pretty-msg-body">${bodyHtml}</div>
    </div>`
}

// The thread visualization: first FRONT + gap marker + last TAIL, so both ends
// are visible and the reader can see the time range of what was actually read.
// The gap marker doubles as the expand button, and every hidden row is already
// here — the caller holds the messages the thread call returned, so expanding
// reveals the middle instead of another ellipsis.
export function renderThreadRows(msgs, ctx, headerText = '') {
  const list = Array.isArray(msgs) ? msgs : []
  const header = headerText ? `<div class="pretty-result-header">${esc(headerText)}</div>` : ''
  const { front, tail } = threadCounts(ctx)
  let rows
  if (list.length > front + tail) {
    const hiddenCount = list.length - front - tail
    const hiddenRows = list.slice(front, list.length - tail).map(m => renderThreadMsg(m, ctx)).join('')
    rows = list.slice(0, front).map(m => renderThreadMsg(m, ctx)).join('')
      + `<div class="pretty-expand-btn" data-fold-id="thread-middle">… ${hiddenCount} messages …</div>`
      + `<div class="pretty-more-rows" data-fold-id="thread-middle" style="display:none"><template>${hiddenRows}</template></div>`
      + (tail ? list.slice(-tail).map(m => renderThreadMsg(m, ctx)).join('') : '')
  } else {
    rows = list.map(m => renderThreadMsg(m, ctx)).join('')
  }
  // The card has no height bound of its own. Expanding a card only to reach
  // another expand is no use. So the card is the picture and nothing else: front
  // rows, the gap marker, tail rows. The marker is the one expand and it is
  // visible where the picture puts it, in the middle.
  return `<div class="tool-pretty-result tool-pretty-thread">${header}${rows}</div>`
}

// --- Tool helpers ---

export function unwrapToolCall(toolName, input) {
  const raw = String(toolName || '')
  if (
    (raw === 'call_mcp_tool' || raw.endsWith(':call_mcp_tool')) &&
    input &&
    typeof input === 'object' &&
    input.ServerName === 'tlda' &&
    typeof input.ToolName === 'string'
  ) {
    return {
      toolName: `tlda/${input.ToolName}`,
      input: input.Arguments && typeof input.Arguments === 'object' ? input.Arguments : {},
    }
  }
  return { toolName: raw, input }
}

export function humanizeToolName(name) {
  let n = (name || '').replace(/^mcp[/_]+/, '').replace(/__/g, '/').replace(/^tlda\./, 'tlda/')
  if (n === 'report') n = 'tlda/report'
  if (n === 'task-append' || n === 'task_append') n = 'tlda/task-append'
  const shorts = { 'tlda/chat': 'chat', 'tlda/delegate': 'delegate', 'tlda/task_done': 'done',
    'tlda/interrupt': 'interrupt', 'tlda/label_agent': 'label', 'tlda/respawn': 'reanimate',
    'tlda/spawn': 'mint', 'tlda/spawn-mailbox': 'mint-mailbox', 'tlda/mint-mailbox': 'mint-mailbox',
    'tlda/name_agent': 'name', 'tlda/search': 'search' }
  return shorts[n] || n
}

// The call, written the way a call is written: the function, then its arguments
// in the order the call made them. Values are clipped so one long string
// argument (a Write's content, a Bash heredoc) can't push the arguments after it
// off the row — every argument stays named even when its value elides. The caps
// are set above what the row carried before this (one unclipped value), so no
// call reads shorter than it used to.
const CALL_ARG_VALUE_MAX = 80
const CALL_ARGS_MAX = 240

function callArgValue(value) {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > CALL_ARG_VALUE_MAX ? `${oneLine.slice(0, CALL_ARG_VALUE_MAX - 1)}…` : oneLine
}

function callArgEntries(input) {
  if (!input || typeof input !== 'object') return []
  const dropSyntheticWaitingOn = typeof input._semanticOutputHandle === 'string'
    && input._semanticOutputHandle.startsWith('agy-step:')
  return Object.entries(input).filter(([key]) =>
    !key.startsWith('_semantic')
    && key !== '_unknownCodexToolKind'
    && key !== 'edit_operation'
    && !(dropSyntheticWaitingOn && key === 'waitingOn'),
  )
}

// The task a report or delegate call is about: named in its arguments, or, for
// a delegate (a mint names none), in the result the call returned.
export function callTaskId(input, prettyResult = '', resultTaskId = '') {
  if (input?.task_id) return String(input.task_id)
  if (resultTaskId) return String(resultTaskId)
  const match = String(prettyResult || '').match(/\bfleet:[0-9a-f]{4}-[0-9a-z]{6,}\b/)
  return match ? match[0] : ''
}

// The four task operations share one activity card. Chat lifecycle cards and
// unrelated tool rows keep their own renderers.
export function taskCallDescriptor(t) {
  const { toolName, input = {} } = unwrapToolCall(t._toolName, t._toolInput || {})
  const tool = humanizeToolName(toolName)
  const kind = tool === 'delegate' && !input.help ? 'delegate'
    : tool === 'tlda/report' ? (input.close || (input.pass && input.close !== false) ? 'close' : 'report')
    : ['tlda/task-append', 'tlda/task_append'].includes(tool) ? 'append' : ''
  if (!kind) return null
  const result = String(t._prettyResult || t._toolResult?.line || '')
  return {
    kind, input, toolName: t._toolName, from: t.from,
    taskId: callTaskId(input, result, t._resultTaskId),
    title: input.description || result.match(/(?:Closed task:|for task:) (.+?)\.?$/)?.[1] || '',
    body: String(kind === 'report' || kind === 'close' ? input.summary || '' : input.message || ''),
    result, status: t._toolStatus, error: t._toolResult?.error || '',
    timestamp: t._activityLatency?.jsonlTs || t.timestamp,
    duration: t._toolDuration, attachments: t._inlineAttachments || [],
    callId: t._toolCallId || '', eventId: t._dbId || null,
  }
}

function taskCallWindow(call) {
  const end = Date.parse(call.timestamp)
  const duration = typeof call.duration === 'object'
    ? Number(call.duration?.secs || 0) * 1000 + Number(call.duration?.nanos || 0) / 1e6
    : Number(call.duration || 0)
  return { start: end - Math.max(duration, 60_000), end: end + 1000 }
}

// Reads only existing task/event routes. A file argument records its path, not
// its contents; recover the actual operation from its stored lifecycle event,
// never from the file as it happens to exist today or the latest whole brief.
export async function resolveTaskCall(call, request, search) {
  let taskId = call.taskId
  let body = call.body
  const recoverBody = call.status === 'completed' && !call.error
    && !/queued durably|not confirmed|held locally|delivery unknown|task remains open/i.test(call.result)
  if (!recoverBody && !taskId) return call
  const window = taskCallWindow(call)
  const inWindow = event => {
    const at = Date.parse(event.timestamp)
    return at >= window.start && at <= window.end && (event.from || event.from_id) === call.from
  }
  if (recoverBody && ['report', 'close'].includes(call.kind) && (!taskId || !body)) {
    const rows = await search(`type:report from:${call.from}`, 100, {
      since: new Date(window.start).toISOString(), before: new Date(window.end).toISOString(),
    })
    const matches = rows.filter(row => inWindow(row)
      && (!taskId || row.task_id === taskId)
      && (!body || row.text === body))
    if (matches.length !== 1) throw new Error('The stored report could not be uniquely matched to this call.')
    const event = (await request('event-by-id', { event_id: matches[0].id }))?.event
    if (!event) throw new Error('The stored report is unavailable.')
    taskId = event.task_id
    body = event.text
  }
  if (!taskId) return { ...call, body }
  const task = (await request('task-by-id', { task_id: taskId }))?.task
  if (!task) throw new Error(`Task ${taskId} is unavailable.`)
  if (recoverBody && !body && call.kind === 'delegate') {
    const events = (await request('task-events', { task_id: taskId }))?.events || []
    const matches = events.filter(event => event.type === 'delegate' && inWindow(event))
    if (matches.length !== 1) throw new Error('The stored delegation could not be uniquely matched to this call.')
    body = matches[0].metadata?.message || ''
  }
  if (recoverBody && !body && call.kind === 'append') {
    const text = String(task.message || '')
    const additions = [...text.matchAll(/^### Appended by ([^\n]+)\n(?:<!--[^\n]*-->\n)?\nAt: ([^\n]+)\n\n/gm)]
    const matches = additions.map((match, i) => ({
      from: match[1], timestamp: match[2],
      text: text.slice(match.index + match[0].length, additions[i + 1]?.index ?? text.length)
        .split(/\n\n---\n\n### (?:Handed off to|Delegated to)/)[0].replace(/\n\n---\s*$/, ''),
    })).filter(inWindow)
    if (matches.length !== 1) throw new Error('The stored follow-up could not be uniquely matched to this call.')
    body = matches[0].text
  }
  return { ...call, taskId, body, task, title: task.description || call.title }
}

export function renderTaskCallCard(call, ctx, { expanded = false, details = false, loading = false, error = '' } = {}) {
  const task = call.task || ctx.getTasks?.().find(task => task.id === call.taskId)
  const title = task?.description || call.title || (loading ? 'Loading task…' : 'Task name unavailable')
  const failed = Boolean(call.error) || call.status === 'error'
  const uncertain = /queued durably|not confirmed|held locally|delivery unknown|task remains open/i.test(call.result)
  const completed = call.status === 'completed' && !failed && !uncertain
  const actions = { append: ['Added to', 'Adding to'], delegate: ['Delegated', 'Delegating'], report: ['Reported on', 'Reporting on'], close: ['Closed', 'Closing'] }
  const action = failed ? `${actions[call.kind][1]} failed` : uncertain ? `${actions[call.kind][1]} · not confirmed` : actions[call.kind][completed ? 0 : 1]
  const label = id => esc(ctx.agentLabel?.(id) || id || 'unavailable')
  const owner = call.kind === 'delegate'
    ? `To ${label(call.input.agent || call.input.mint?.name || task?.agent)} · by ${label(call.from)}`
    : `Current owner: ${task?.agent ? label(task.agent) : loading ? 'loading…' : 'unavailable'}`
  const text = call.body || (loading ? 'Loading the message…' : call.input.file ? 'Message unavailable.' : 'No message supplied.')
  const body = resolveInlineAttachments(text, call.attachments, ctx.renderMarkdown || (value => value))
  const long = foldsPastText(text, { lines: 12, chars: 800 })
  const folded = long && !expanded
  const detail = `${call.toolName}\n${JSON.stringify(call.input, null, 2)}${call.result ? `\n\n${call.result}` : ''}${call.taskId ? `\n\nTask: ${call.taskId}` : ''}`
  return `<div class="tool-line tool-pretty-result task-call-card" data-tool-name="${esc(call.toolName)}"${call.callId ? ` data-tool-id="${esc(call.callId)}"` : ''}>`
    + `<div class="task-call-action"><strong>${esc(action)}</strong></div>`
    + `<div class="task-call-title"><em>${esc(title)}</em></div>`
    + `<div class="tool-detail task-call-owner">${owner}</div>`
    + `<div class="pretty-msg-body fold-body${folded ? ' code-collapsed' : ''}"${folded ? ' style="max-height:16.8em"' : ''}>${body}</div>`
    + (folded || !details
      ? '<div class="task-call-controls">'
        + (folded ? '<button type="button" class="code-block-toggle" data-task-call-open="message">show all</button>' : '')
        + (folded && !details ? '<span class="task-call-controls-sep" aria-hidden="true">|</span>' : '')
        + (details ? '' : '<button type="button" class="code-block-toggle" data-task-call-open="details">details</button>')
        + '</div>'
      : '')
    + (failed || uncertain ? `<div class="tool-detail">${esc(call.error || call.result)}</div>` : '')
    + (error ? `<div class="tool-detail">${esc(error)}</div>` : '')
    + (details ? `<pre class="tool-detail">${esc(detail)}</pre>` : '')
    + '</div>'
}

// The act a report or delegation performed, in one line.
export function taskCallActLine(toolName, rawInput, resultTaskId = '') {
  const { toolName: unwrappedName, input } = unwrapToolCall(toolName, rawInput)
  const tool = humanizeToolName(unwrappedName)
  if (!input || typeof input !== 'object') return ''
  if ((tool === 'tlda/task-append' || tool === 'tlda/task_append') && input.task_id) {
    return `appended to task ${input.task_id}`
  }
  if (tool === 'tlda/report' && input.task_id) {
    return `${input.close ? 'closed task' : 'reported on task'} ${input.task_id}${input.verified ? ' (verified)' : ''}`
  }
  if (tool === 'delegate') {
    if (input.help) return 'listed delegation choices'
    const desc = input.description ? ` → ${input.description}` : ''
    const task = resultTaskId || input.task_id ? ` [${resultTaskId || input.task_id}]` : ''
    if (input.mint && typeof input.mint === 'object') {
      return `minted ${input.mint.name || 'an agent'}${input.mint.model ? ` (${input.mint.model}${input.mint.effort ? `, ${input.mint.effort}` : ''})` : ''}${desc}${task}`
    }
    if (input.agent) return `${input.task_id ? 'handed task to' : 'delegated to'} ${input.agent}${desc}${task}`
  }
  return ''
}

// A file tool's act from its own arguments, so the row leads with the file's
// name rather than a path clipped before it.
export function fileToolActLine(toolName, input) {
  if (!input || typeof input !== 'object') return ''
  const tool = String(toolName || '').toLowerCase()
  if (tool === 'filechange' && Array.isArray(input.files) && input.files.length) {
    const names = input.files.map(f => String(f).split('/').pop()).filter(Boolean)
    if (names.length) return `edited ${names.join(', ')}`
  }
  const file = input.file_path || input.path || ''
  if (!file || typeof file !== 'string') return ''
  const name = file.split('/').pop()
  if (tool === 'read') {
    const start = Number(input.offset)
    const count = Number(input.limit)
    if (Number.isFinite(start) && start > 0 && Number.isFinite(count) && count > 0) return `read ${name} lines ${start}–${start + count - 1}`
    if (Number.isFinite(start) && start > 0) return `read ${name} from line ${start}`
    return `read ${name}`
  }
  if (tool === 'edit' || tool === 'multiedit') return `edited ${name}`
  return ''
}

export function formatActivityDuration(duration) {
  if (duration == null || duration === '' || typeof duration === 'boolean') return ''
  let ms = NaN
  if (typeof duration === 'number') {
    ms = duration
  } else if (typeof duration === 'object') {
    if (duration.secs != null || duration.nanos != null) {
      const secs = Number(duration.secs ?? 0)
      const nanos = Number(duration.nanos ?? 0)
      if (Number.isFinite(secs) && Number.isFinite(nanos) && secs >= 0 && nanos >= 0) {
        ms = secs * 1000 + nanos / 1e6
      }
    } else if (duration.ms != null || duration.durationMs != null) {
      ms = Number(duration.ms ?? duration.durationMs)
    }
  } else if (typeof duration === 'string') {
    const s = duration.trim()
    if (!s) return ''
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      ms = Number(s)
    } else {
      const msMatch = /^(\d+(?:\.\d+)?)\s*ms$/i.exec(s)
      if (msMatch) {
        ms = Number(msMatch[1])
      } else {
        const sMatch = /^(\d+(?:\.\d+)?)\s*s$/i.exec(s)
        if (sMatch) {
          ms = Number(sMatch[1]) * 1000
        } else {
          const hmMatch = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?$/i.exec(s)
          if (hmMatch && (hmMatch[1] || hmMatch[2] || hmMatch[3])) {
            ms = ((Number(hmMatch[1] || 0) * 3600) + (Number(hmMatch[2] || 0) * 60) + Number(hmMatch[3] || 0)) * 1000
          }
        }
      }
    }
  }
  if (!Number.isFinite(ms) || ms < 0) return ''
  const roundedMs = Math.round(ms)
  if (roundedMs < 1000) return `${roundedMs}ms`
  if (ms < 10000) {
    const tenths = Math.round(ms / 100) / 10
    if (tenths < 10) return `${tenths.toFixed(1)}s`
  }
  const totalSecs = Math.round(ms / 1000)
  if (totalSecs < 60) return `${totalSecs}s`
  if (totalSecs < 3600) {
    const mins = Math.floor(totalSecs / 60)
    const secs = totalSecs % 60
    return secs > 0 ? `${mins}m${secs}s` : `${mins}m`
  }
  const totalMins = Math.floor(totalSecs / 60)
  const hours = Math.floor(totalMins / 60)
  const mins = totalMins % 60
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`
}

// What a call did, from its result digest (shared/activity-result.mjs), as the
// row's one line: the lines a read returned.
export function resultActLine(result) {
  if (!result || typeof result !== 'object') return ''
  if (result.read?.file) {
    const r = result.read
    const name = String(r.file).split('/').pop()
    const range = r.start != null && r.end != null ? ` lines ${r.start}–${r.end}` : ''
    return `read ${name}${range}${r.total != null ? ` of ${r.total}` : ''}`
  }
  return ''
}

function resultLineDurationString(line) {
  if (typeof line !== 'string') return ''
  const match = line.trim().match(/^Duration:\s*(.+)$/i)
  if (!match) return ''
  return formatActivityDuration(match[1])
}

function isBashBoilerplateResultLine(line) {
  if (typeof line !== 'string') return false
  const trimmed = line.trim()
  if (!trimmed) return true
  if (/^(?:the\s+)?command\s+exited\s+with\s+code\s+0\.?$/i.test(trimmed)) return true
  if (/^exit\s+(?:code\s+)?0\.?$/i.test(trimmed)) return true
  if (resultLineDurationString(trimmed)) return true
  return false
}

function bashCardSummary(input) {
  if (!input || typeof input !== 'object') return ''
  const raw = input.toolSummary || input.toolAction || input.description || ''
  if (typeof raw !== 'string') return ''
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const cmd = typeof input.command === 'string' ? input.command.replace(/\s+/g, ' ').trim() : ''
  if (cmd && clean === cmd) return ''
  return clean
}

function isChecklistTool(toolName) {
  const n = normalizedToolName(toolName).replace(/[\s-]+/g, '_')
  return n === 'todowrite' || n === 'update_steps' || n === 'update_plan' || n === 'write_todos'
}

function extractChecklistItems(input) {
  if (!input || typeof input !== 'object') return null
  const raw = Array.isArray(input.todos)
    ? input.todos
    : (Array.isArray(input.steps) ? input.steps : (Array.isArray(input.plan) ? input.plan : null))
  if (!raw) return null
  return raw
    .map((item) => {
      const text = String(item?.text ?? item?.title ?? item?.content ?? item?.step ?? '').replace(/\s+/g, ' ').trim()
      if (!text) return null
      const rawStatus = String(item?.status || 'pending').trim().toLowerCase()
      const status = rawStatus === 'done' || rawStatus === 'completed' || rawStatus === 'complete'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'working'
          ? 'in_progress'
          : rawStatus === 'failed'
            ? 'failed'
            : rawStatus === 'skipped' || rawStatus === 'cancelled' || rawStatus === 'canceled'
              ? 'skipped'
              : 'pending'
      return { text, status }
    })
    .filter(Boolean)
}

function renderChecklistItemsHtml(items) {
  if (!Array.isArray(items) || items.length === 0) return ''
  const marks = {
    completed: ['checklist-done', '✓'],
    in_progress: ['checklist-active', '▸'],
    failed: ['checklist-failed', '✗'],
    skipped: ['checklist-skipped', '–'],
    pending: ['checklist-pending', '○'],
  }
  const rows = items.map((item) => {
    const [cls, mark] = marks[item.status] || marks.pending
    return `<li class="checklist-item ${cls}"><span class="checklist-mark" aria-hidden="true">${mark}</span><span class="checklist-text">${esc(item.text)}</span></li>`
  }).join('')
  return `<ul class="tool-checklist">${rows}</ul>`
}

function isChecklistBoilerplateResultLine(line) {
  if (typeof line !== 'string') return false
  const trimmed = line.trim()
  if (!trimmed) return true
  if (/^ok\.?$/i.test(trimmed)) return true
  if (/^(?:todos?|plan|steps?)\s+(?:have\s+been\s+)?updated\.?$/i.test(trimmed)) return true
  return false
}

function isManageTaskTool(toolName) {
  return normalizedToolName(toolName).replace(/[\s-]+/g, '_') === 'manage_task'
}

function manageTaskPresentation(input) {
  const action = String(input?.Action ?? input?.action ?? '').trim().toLowerCase()
  const rawTaskId = String(input?.TaskId ?? input?.taskId ?? input?.task_id ?? '').trim()
  const shortId = rawTaskId.includes('/') ? rawTaskId.split('/').pop() : rawTaskId
  const rawInput = typeof (input?.Input ?? input?.input) === 'string'
    ? String(input?.Input ?? input?.input).replace(/\s+/g, ' ').trim()
    : ''
  const snippet = rawInput.length > 60 ? `${rawInput.slice(0, 59)}…` : rawInput
  if (action === 'status') return { label: 'Task status', target: shortId }
  if (action === 'kill') return { label: 'Stop task', target: shortId }
  if (action === 'list') return { label: 'List background tasks', target: '' }
  if (action === 'send_input') return { label: 'Send input', target: [shortId, snippet].filter(Boolean).join(' · ') }
  return { label: 'Background task', target: [action, shortId].filter(Boolean).join(' ') }
}

function isInvokeSubagentTool(toolName) {
  return normalizedToolName(toolName).replace(/[\s-]+/g, '_') === 'invoke_subagent'
}

function extractSubagentSessionId(t) {
  const fromInput = t?._toolInput?._semanticSubagentSessionId || t?._toolInput?.subagentSessionId || ''
  if (typeof fromInput === 'string' && fromInput.trim()) return fromInput.trim()
  const raw = String(t?._toolResult?.line || t?._prettyResult || '')
  const match = raw.match(/"conversationId"\s*:\s*"([\da-f-]{36})"/i)
  return match ? match[1] : ''
}

function findWrappedSubagent(t, ctx) {
  const agents = typeof ctx?.getAgents === 'function' ? ctx.getAgents() : []
  if (!Array.isArray(agents) || agents.length === 0) return null
  const sessionId = extractSubagentSessionId(t)
  if (sessionId) {
    const bySession = agents.find(a => a && String(a.session_id || '') === sessionId)
    if (bySession) return bySession
  }
  const role = String(t?._toolInput?.Role ?? t?._toolInput?.role ?? '').trim()
  if (!role || !t?.from) return null
  const roleLower = role.toLowerCase()
  const roleNorm = roleLower.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const children = agents.filter(a => a && a.parent_agent_id === t.from)
  if (!children.length) return null
  return children.find((a) => {
    const name = String(a.name || a.friendly_name || '').toLowerCase()
    return name.endsWith(`:${roleLower}`) || (roleNorm && name.endsWith(`:${roleNorm}`))
  }) || null
}

function renderSubagentBriefHtml(t, ctx) {
  const prompt = String(t?._toolInput?.Prompt ?? t?._toolInput?.prompt ?? '').trim()
  if (!prompt) return ''
  const body = resolveInlineAttachments(prompt, t._inlineAttachments || [], ctx.renderMarkdown || (text => text), t)
  const shouldFold = foldsPastText(prompt, { lines: 6, chars: 480 })
  if (!shouldFold) {
    return `<div class="subagent-brief-inline"><div class="pretty-msg-body subagent-brief-body">${body}</div></div>`
  }
  const lines = prompt.split('\n')
  const toggleLabel = lines.length > 1 ? `${lines.length} lines — show all` : 'show all'
  const escapedToggleLabel = esc(toggleLabel).replace(/'/g, '&#39;')
  return `<div class="code-block-wrap code-card subagent-brief-wrap fold-collapsible">${foldCollapseShell('code')}`
    + `<div class="code-block-header code-block-header-fold"><span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.fold-body');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='8.4em';e.textContent='${escapedToggleLabel}'}})(this)">${esc(toggleLabel)}</span></div>`
    + `<div class="pretty-msg-body subagent-brief-body fold-body code-collapsed" style="max-height:8.4em">${body}</div>`
    + `</div>`
}

function isSubagentBoilerplateResultLine(line) {
  if (typeof line !== 'string') return false
  return /^created the following subagent\b/i.test(line.trim())
}

// The digest drawn under the row: why it failed and what it produced.
// `shownResult` is the result text when the card draws it in full; its first
// line is then already on the card, and the digest of it is not repeated.
function renderResultDigest(result, ctx, failed, shownResult = '', options = {}) {
  if (!result || typeof result !== 'object') return failed ? '<div class="tool-detail tool-error">✗ failed</div>' : ''
  let html = ''
  if (failed) html += `<div class="tool-detail tool-error">✗ ${esc(result.error || 'failed')}</div>`
  else if (result.line && !(shownResult && firstNonEmptyLine(shownResult) === result.line)) {
    const trimmed = String(result.line).trim()
    const isPromotedDuration = Boolean(resultLineDurationString(trimmed))
    const isSuppressedBashSuccess = Boolean(options.isBash) && isBashBoilerplateResultLine(trimmed)
    const isSuppressedChecklist = Boolean(options.isChecklist) && isChecklistBoilerplateResultLine(trimmed)
    const isSuppressedSubagent = Boolean(options.isSubagent) && isSubagentBoilerplateResultLine(trimmed)
    if (!isPromotedDuration && !isSuppressedBashSuccess && !isSuppressedChecklist && !isSuppressedSubagent) {
      html += `<div class="tool-detail">${esc(result.line)}</div>`
    }
  }
  return html
}

function firstNonEmptyLine(text) {
  return String(text ?? '').split('\n').map(s => s.trim()).find(Boolean) || ''
}

export function toolCallArgs(input, fallbackArg = '') {
  // `_semantic*` keys are stamped onto _toolInput by the dedup merge, not by the
  // agent — they were never part of the call.
  const entries = callArgEntries(input)
  if (!entries.length) return fallbackArg ? callArgValue(fallbackArg) : ''
  let out = ''
  for (const [key, value] of entries) {
    const part = `${key}: ${callArgValue(value)}`
    if (out && out.length + 2 + part.length > CALL_ARGS_MAX) { out += ', …'; break }
    out = out ? `${out}, ${part}` : part
  }
  return out
}

export function toolCallFullArgs(input, fallbackArg = '') {
  const entries = callArgEntries(input)
  if (!entries.length) return String(fallbackArg || '').trim()
  return entries.map(([key, value]) => {
    const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
    return `${key}: ${text.trim()}`
  }).join(', ')
}

export function toolToCommand(name, input) {
  if (!name || !input) return ''
  const n = name.toLowerCase().replace(/^mcp__\w+__/, '')
  switch (n) {
    case 'bash': return input.command || ''
    case 'grep': {
      const parts = ['grep']
      if (input['-i']) parts.push('-i')
      if (input.multiline) parts.push('-P')
      if (input['-A']) parts.push(`-A ${input['-A']}`)
      if (input['-B']) parts.push(`-B ${input['-B']}`)
      if (input['-C'] || input.context) parts.push(`-C ${input['-C'] || input.context}`)
      if (input.output_mode === 'files_with_matches') parts.push('-l')
      else if (input.output_mode === 'count') parts.push('-c')
      else parts.push('-n')
      if (input.glob) parts.push(`--include='${input.glob}'`)
      if (input.type) parts.push(`--include='*.${input.type}'`)
      parts.push(`'${(input.pattern || '').replace(/'/g, "'\\''")}'`)
      parts.push(input.path || '.')
      if (input.head_limit) parts.push(`| head -${input.head_limit}`)
      return parts.join(' ')
    }
    case 'read': {
      if (input.offset && input.limit) {
        const end = input.offset + input.limit
        return `sed -n '${input.offset},${end}p' '${input.file_path}'`
      }
      return `cat -n '${input.file_path || ''}'`
    }
    case 'glob': return `find ${input.path || '.'} -name '${input.pattern || ''}'`
    default: return ''
  }
}

export function toolArgSummary(input, toolName) {
  if (!input) return ''
  const n = (toolName || '').toLowerCase()
  if (n === 'name') return `${input.agent} → ${input.friendly_name}`
  if (n === 'label') return `${input.agent}: ${(input.labels || []).join(', ')}`
  if (n === 'delegate') return `${input.agent}: ${input.description || ''}`
  if (n === 'interrupt') return `${input.agent}${input.message ? ' — ' + input.message : ''}`
  if (n === 'chat') return `→${input.to || 'manager'}: ${input.message || ''}`
  if (input.to) return input.to
  if (input.agent) return input.agent
  if (input.file_path) return input.file_path
  if (input.path) return input.path
  if (input.command) return input.command
  if (input.pattern) return input.pattern
  if (input.message) return input.message
  if (input.query) return input.query
  return ''
}

/**
 * Which files hold text a person reads, and which hold code.
 *
 * The same rendering code is used throughout so everything works everywhere;
 * `\(` and `\[` used to show as literal delimiters in edit tool calls.
 *
 * This is the whole decision, and it was written twice: the Write card asked
 * `/\.md$/` and `/\.tex$/`, and the Edit diff asked only `/\.tex$/` -- so a
 * Write of a Markdown file rendered its prose and math, and an Edit of the same
 * file showed the raw source. One encoding, both cards.
 *
 * Everything not named here stays literal, which is the point: a diff of a .ts
 * file is code, and running code through a prose renderer is the opposite
 * failure.
 */
export function isReaderTexPath(filePath) {
  return /\.tex$/i.test(String(filePath || ''))
}

export function isReaderMarkdownPath(filePath) {
  return /\.(md|markdown|qmd|mdx)$/i.test(String(filePath || ''))
}

export function toolContentDetail(name, input) {
  if (!input) return ''
  const n = (name || '').toLowerCase()
  if (n === 'edit') {
    const ns = input.new_string || ''
    const os = input.old_string || ''
    if (ns && os) {
      const newLines = ns.split('\n').filter(l => l.trim())
      const snippet = newLines[0]?.trim() || ''
      const addCount = ns.split('\n').length
      const delCount = os.split('\n').length
      return snippet ? `+${addCount}/-${delCount}: ${snippet}` : `+${addCount}/-${delCount}`
    }
    return ''
  }
  if (n === 'write') {
    const content = input.content || ''
    const lines = content.split('\n')
    const firstLine = lines.find(l => l.trim())?.trim() || ''
    return firstLine ? `${lines.length} lines: ${firstLine}` : `${lines.length} lines`
  }
  if (n === 'read') {
    const fp = input.file_path || ''
    const offset = input.offset ? ` @${input.offset}` : ''
    const limit = input.limit ? ` (${input.limit} lines)` : ''
    return fp ? `${fp}${offset}${limit}` : ''
  }
  if (n === 'bash') return '' // command is in the arg line
  if (n === 'grep') {
    const pat = input.pattern || ''
    const path = input.path || ''
    return path ? `/${pat}/ in ${path}` : `/${pat}/`
  }
  if (n === 'glob') {
    const pat = input.pattern || ''
    const path = input.path || ''
    return path ? `${pat} in ${path}` : ''
  }
  if (n === 'agent') {
    return input.description || input.prompt || ''
  }
  return ''
}

// --- Rendering helpers (need ctx for highlightSyntax, langFromFilePath, preambleMacros) ---

// Render a block of .tex content with inline KaTeX. Handles:
//   - Blank lines → <br>
//   - Comment lines → shown as-is (dimmed)
//   - Structural commands (\begin, \end, \section, etc.) → <code>
//   - Display math $$...$$ or \[...\], including multiline blocks → KaTeX display mode
//   - Other lines → inline $...$ segments rendered, rest as escaped text
export function renderTexLines(content, macros) {
  const rendered = []
  // Tool-call TeX must accept the same delimiters as ordinary chat. Without
  // this shared normalization, chat rendered \(...\) while Edit/Write cards
  // exposed the literal delimiters, even though both appeared in one thread.
  const lines = normalizeChatDisplayMathDelimiters(content).split('\n')
  let display = null

  const renderDisplay = (tex, fallbackLines) => {
    try { return katex.renderToString(tex.trim(), { displayMode: true, throwOnError: false, macros }) }
    catch { return fallbackLines.map(line => esc(line)).join('<br>') }
  }

  const renderLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed) return '<br>'
    if (trimmed.startsWith('%')) return `<span class="tex-comment">${esc(line)}</span>`
    if (/^\\(begin|end|documentclass|usepackage|chapter|section|subsection|paragraph|label|item|caption)\b/.test(trimmed)) {
      return `<code class="tex-struct">${esc(line)}</code>`
    }
    // Display math: $$...$$ or \[...\]
    const dispMatch = trimmed.match(/^\$\$([\s\S]*)\$\$$/) || trimmed.match(/^\\\[([\s\S]*)\\\]$/)
    if (dispMatch) {
      try { return katex.renderToString(dispMatch[1], { displayMode: true, throwOnError: false, macros }) }
      catch { return `<code>${esc(line)}</code>` }
    }
    // Inline math: split on $...$ segments, render each
    const parts = line.split(/(\$[^$\n]+\$)/)
    if (parts.length === 1) return esc(line) // no math
    return parts.map(p => {
      if (p.length > 2 && p.startsWith('$') && p.endsWith('$')) {
        try { return katex.renderToString(p.slice(1, -1), { displayMode: false, throwOnError: false, macros }) }
        catch { return esc(p) }
      }
      return esc(p)
    }).join('')
  }

  for (const line of lines) {
    if (display) {
      const closeIndex = line.indexOf(display.close)
      display.raw.push(line)
      if (closeIndex >= 0) {
        display.tex.push(line.slice(0, closeIndex))
        rendered.push(renderDisplay(display.tex.join('\n'), display.raw))
        const rest = line.slice(closeIndex + display.close.length)
        display = null
        if (rest.trim()) rendered.push(renderLine(rest))
      } else {
        display.tex.push(line)
      }
      continue
    }

    const trimmed = line.trim()
    const bracketOpen = line.indexOf('\\[')
    const dollarOpen = line.indexOf('$$')
    const hasBracketOpen = bracketOpen >= 0 && (dollarOpen < 0 || bracketOpen < dollarOpen)
    const open = hasBracketOpen
      ? { start: '\\[', close: '\\]', index: bracketOpen }
      : dollarOpen >= 0 ? { start: '$$', close: '$$', index: dollarOpen } : null

    if (!open || (trimmed.startsWith('%')) || (/^\\(begin|end|documentclass|usepackage|chapter|section|subsection|paragraph|label|item|caption)\b/.test(trimmed))) {
      rendered.push(renderLine(line))
      continue
    }

    const before = line.slice(0, open.index)
    if (before.trim()) rendered.push(renderLine(before))
    const texStart = open.index + open.start.length
    const closeIndex = line.indexOf(open.close, texStart)
    if (closeIndex >= 0) {
      rendered.push(renderDisplay(line.slice(texStart, closeIndex), [line]))
      const rest = line.slice(closeIndex + open.close.length)
      if (rest.trim()) rendered.push(renderLine(rest))
      continue
    }

    display = {
      close: open.close,
      tex: [line.slice(texStart)],
      raw: [line],
    }
  }

  if (display) rendered.push(...display.raw.map(line => esc(line)))
  return rendered.join('<br>')
}

export function renderEditDiff(input, ctx, opts = {}) {
  if (typeof input?.old_string !== 'string' || typeof input?.new_string !== 'string') return ''
  const { langFromFilePath, highlightSyntax } = ctx
  // propose_edit names its target `file`; the Edit tool uses `file_path`.
  const filePath = input.file_path || input.file || ''
  const uid = stableId('diff', filePath, input.old_string || '', input.new_string || '', input.diff || '')
  const isTeX = isReaderTexPath(filePath)
  // A diff of a Markdown file is prose, and reads as prose in the Write card
  // already. It rendered as raw source here -- the same file, the same thread,
  // two answers.
  const isMarkdown = !isTeX && isReaderMarkdownPath(filePath) && Boolean(ctx.renderMarkdown)
  const lang = !isTeX && !isMarkdown ? langFromFilePath(filePath) : ''
  const renderSide = (str) => {
    if (isMarkdown) {
      return `<div class="pretty-msg-body diff-md">${ctx.renderMarkdown(esc(str))}</div>`
    }
    if (!isTeX) {
      const escaped = esc(str)
      return `<pre><code>${lang ? highlightSyntax(escaped, lang) : escaped}</code></pre>`
    }
    if (input.canonical_source?.scope) {
      const tex = str.replace(/^\s*\\begin\{[^}]+\}\s*/, '').replace(/\s*\\end\{[^}]+\}\s*$/, '')
      return `<div class="diff-tex">${katex.renderToString(tex, { displayMode: true, throwOnError: false, macros: ctx.preambleMacros || {} })}</div>`
    }
    return `<div class="diff-tex">${renderTexLines(str, ctx.preambleMacros || {})}</div>`
  }
  const lineCount = Math.max(
    (input.old_string.match(/\n/g) || []).length + 1,
    (input.new_string.match(/\n/g) || []).length + 1,
  )
  const h = ctx?.foldHeights?.diff ?? 0
  const shouldFold = foldsPast(lineCount, h)
  const foldCls = shouldFold ? ' code-collapsed' : ''
  const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
  const toggleHtml = shouldFold
    ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.fold-body');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lineCount} lines — show all'}})(this)">${lineCount} lines — show all</span>`
    : ''
  const header = shouldFold
    ? `<div class="code-block-header"><span class="code-block-lang">diff</span>${toggleHtml}</div>`
    : ''
  // Location + scope header: which file (and line, when known), how many lines
  // change. For a propose, a "tentative" badge marks the edit as not-yet-applied.
  const addCount = opts.addCount ?? ((input.new_string.match(/\n/g) || []).length + 1)
  const delCount = opts.delCount ?? ((input.old_string.match(/\n/g) || []).length + 1)
  const base = filePath ? filePath.split('/').pop() : ''
  const locText = base ? `${base}${opts.line ? ':' + opts.line : ''}` : ''
  const tentativeBadge = opts.isPropose ? `<span class="edit-diff-badge edit-diff-tentative">tentative</span>` : ''
  const extraBadge = opts.badge ? `<span class="edit-diff-badge">${esc(opts.badge)}</span>` : ''
  const extraLocHtml = opts.extraLocHtml || ''
  const revisions = input.canonical_source?.before_revision && input.canonical_source?.after_revision
    ? `<span class="edit-diff-revisions" data-before-revision="${esc(input.canonical_source.before_revision)}" data-after-revision="${esc(input.canonical_source.after_revision)}"></span>` : ''
  const locHeader = (locText || tentativeBadge || extraBadge || extraLocHtml)
    ? `<div class="edit-diff-loc">${tentativeBadge}${extraBadge}${locText ? `<span class="edit-diff-path">${esc(locText)}</span>` : ''}<span class="edit-diff-stat">+${addCount} −${delCount}</span></div>${revisions}${extraLocHtml}`
    : ''
  const propIdAttr = opts.proposalId ? ` data-proposal-id="${esc(opts.proposalId)}"` : ''
  const wrapCls = `code-block-wrap code-card edit-diff-wrap${opts.isPropose ? ' edit-diff-propose' : ''}${opts.fromUnified ? ' edit-unified-side-by-side-wrap' : ''}${shouldFold ? ' fold-collapsible' : ''}`
  return `<div class="${wrapCls}"${propIdAttr}>${shouldFold ? foldCollapseShell('code') : ''}${locHeader}${header}
    <div class="edit-diff fold-body${isTeX ? ' tex-diff' : ''}${foldCls}" id="${uid}"${foldStyle}>
      <div class="diff-side diff-old"><div class="diff-label">−</div>${renderSide(input.old_string)}</div>
      <div class="diff-side diff-new"><div class="diff-label">+</div>${renderSide(input.new_string)}</div>
    </div>
  </div>`
}

function unifiedDiffToEditStrings(diff, { includeHunks = true } = {}) {
  const oldLines = []
  const newLines = []
  let sawChange = false
  for (const rawLine of diff.split('\n')) {
    if (
      rawLine.startsWith('diff --git ') ||
      rawLine.startsWith('index ') ||
      rawLine.startsWith('--- ') ||
      rawLine.startsWith('+++ ') ||
      rawLine.startsWith('new file mode ') ||
      rawLine.startsWith('deleted file mode ') ||
      rawLine.startsWith('similarity index ') ||
      rawLine.startsWith('rename from ') ||
      rawLine.startsWith('rename to ') ||
      rawLine.startsWith('\\ No newline at end of file')
    ) continue
    if (rawLine.startsWith('@@')) {
      if (includeHunks) {
        if (oldLines.length || newLines.length) {
          oldLines.push('')
          newLines.push('')
        }
        oldLines.push(rawLine)
        newLines.push(rawLine)
      }
      continue
    }
    if (rawLine.startsWith('-')) {
      oldLines.push(rawLine.slice(1))
      sawChange = true
      continue
    }
    if (rawLine.startsWith('+')) {
      newLines.push(rawLine.slice(1))
      sawChange = true
      continue
    }
    const line = rawLine.startsWith(' ') ? rawLine.slice(1) : rawLine
    oldLines.push(line)
    newLines.push(line)
  }
  if (!sawChange) return null
  return {
    old_string: oldLines.join('\n'),
    new_string: newLines.join('\n'),
  }
}

function regionTransferEditInput(toolName, input, prettyResult) {
  if (!String(toolName || '').toLowerCase().endsWith('region_transfer')) return null
  const diff = String(prettyResult || '').match(/```diff\n([\s\S]*?)\n```/)?.[1]
  const sides = diff ? unifiedDiffToEditStrings(diff, { includeHunks: false }) : null
  return sides ? { ...input, file_path: input?.target_file, ...sides } : null
}

export function renderUnifiedEditDiff(input, ctx, opts = {}) {
  const diff = typeof input?.diff === 'string' ? input.diff : ''
  if (!diff.trim()) return ''
  const filePath = input.file_path || input.file || input.path || ''
  const base = filePath ? filePath.split('/').pop() : ''
  const op = input.op ? String(input.op) : ''
  const lines = diff.split('\n')
  const addCount = lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).length
  const delCount = lines.filter(l => l.startsWith('-') && !l.startsWith('---')).length
  const sideBySide = unifiedDiffToEditStrings(diff)
  if (sideBySide) {
    const moved = input.movedTo ? `<div class="edit-diff-loc"><span class="edit-diff-path">→ ${esc(input.movedTo)}</span></div>` : ''
    return renderEditDiff(
      { ...input, old_string: sideBySide.old_string, new_string: sideBySide.new_string },
      ctx,
      { ...opts, addCount, delCount, badge: op, fromUnified: true, extraLocHtml: moved },
    )
  }
  const lineCount = Math.max(lines.length, 1)
  const h = ctx?.foldHeights?.diff ?? 0
  const shouldFold = foldsPast(lineCount, h)
  const foldCls = shouldFold ? ' code-collapsed' : ''
  const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
  const toggleHtml = shouldFold
    ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.fold-body');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lineCount} lines — show all'}})(this)">${lineCount} lines — show all</span>`
    : ''
  const body = lines.map(line => {
    let cls = 'diff-line'
    if (line.startsWith('@@')) cls += ' diff-hunk'
    else if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add'
    else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del'
    return `<span class="${cls}">${esc(line) || ' '}</span>`
  }).join('\n')
  const locHeader = (base || op)
    ? `<div class="edit-diff-loc">${op ? `<span class="edit-diff-badge">${esc(op)}</span>` : ''}${base ? `<span class="edit-diff-path">${esc(base)}</span>` : ''}<span class="edit-diff-stat">+${addCount} −${delCount}</span></div>`
    : ''
  const moved = input.movedTo ? `<div class="edit-diff-loc"><span class="edit-diff-path">→ ${esc(input.movedTo)}</span></div>` : ''
  return `<div class="code-block-wrap code-card edit-diff-wrap edit-unified-diff-wrap${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}${locHeader}${moved}
    <div class="code-block-header"><span class="code-block-lang">diff</span>${toggleHtml}<span class="code-block-copy" title="Copy">⎘</span></div>
    ${copySourceTemplate(diff)}<pre class="edit-unified-diff fold-body${foldCls}"${foldStyle}><code>${body}</code></pre>
  </div>`
}

export function renderCodeCard(toolName, input, ctx, { omitComments = false } = {}) {
  if (!input) return ''
  const { langFromFilePath, highlightSyntax } = ctx
  const n = (toolName || '').toLowerCase()

  if (n === 'code' && input.code) {
    const code = String(input.code).trim()
    const highlighted = highlightSyntax(esc(code), 'javascript')
    return `<div class="code-block-wrap code-card">
      <div class="code-block-header"><span class="code-block-lang">javascript</span><span class="code-block-copy" title="Copy">⎘</span></div>
      ${copySourceTemplate(code)}<pre><code data-lang="javascript" data-highlighted="1">${highlighted}</code></pre>
    </div>`
  }

  if (n === 'bash' && input.command) {
    // Laid out one step to a line. The copy button still hands over exactly what
    // the agent ran -- what you paste should be what happened, not our rendering
    // of it. See format-shell-command.mjs.
    const source = input.command
    const cmd = formatShellCommand(source, { omitComments })
    const lines = cmd.split('\n')
    const escaped = esc(cmd)
    const highlighted = highlightSyntax(escaped, 'bash')
    const h = ctx?.foldHeights?.bash ?? 10
    const shouldFold = foldsPast(lines.length, h)
    const foldClass = shouldFold ? ' code-collapsed' : ''
    const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
    const toggleHtml = shouldFold
      ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('pre');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
      : ''
    const headerHtml = shouldFold
      ? `<div class="code-block-header code-block-header-fold">${toggleHtml}</div>`
      : ''
    return `<div class="code-block-wrap code-card code-card-bash${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}
      ${headerHtml}${copySourceTemplate(source)}<pre class="code-bash${foldClass}"${foldStyle}><code data-lang="bash" data-highlighted="1">${highlighted}</code></pre>
    </div>`
  }

  if (n === 'write' && input.content) {
    const content = input.content
    const lines = content.split('\n')
    if (lines.length < 2) return ''
    const filePath = input.file_path || ''
    const isMd = isReaderMarkdownPath(filePath)
    const isTex = isReaderTexPath(filePath)
    const lang = langFromFilePath(filePath)
    const escaped = esc(content)
    if (isTex) {
      const h = ctx?.foldHeights?.write ?? 10
      const shouldFold = foldsPast(lines.length, h)
      const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
      const name = filePath.split('/').pop() || 'file.tex'
      const uid = stableId('tex-write', filePath, content)
      const toggleHtml = shouldFold
        ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.diff-tex');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
        : ''
      const rendered = renderTexLines(content, ctx.preambleMacros || {})
      return `<div class="code-block-wrap code-card${shouldFold ? ' fold-collapsible' : ''}" id="${uid}">${shouldFold ? foldCollapseShell('code') : ''}
        <div class="code-block-header"><span class="code-block-lang">tex</span><span class="tex-filename">${esc(name)}</span>${toggleHtml}<span class="code-block-copy" title="Copy">⎘</span></div>
        ${copySourceTemplate(content)}<div class="diff-tex fold-body${shouldFold ? ' code-collapsed' : ''}"${foldStyle}>${rendered}</div>
      </div>`
    }
    if (isMd) {
      // Markdown writes are monitoring content (a written file), so they're foldable
      // per the md fold-height pref. Default pref is 0 (never fold). Render with
      // markdown+KaTeX so LaTeX in scratch files is readable.
      const isScratch = /\/scratch\//.test(filePath)
      const name = filePath.split('/').pop() || 'file.md'
      const chipClass = isScratch ? 'md-file-card scratch-card' : 'md-file-card'
      const h = ctx?.foldHeights?.md ?? 0
      const shouldFold = foldsPast(lines.length, h)
      const maxH = shouldFold ? `max-height:${(h * 1.4).toFixed(1)}em;` : ''
      const foldStyle = shouldFold ? ` style="${maxH}"` : ''
      const toggleHtml = shouldFold
        ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.fold-body');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
        : ''
      const foldCls = shouldFold ? ' code-collapsed' : ''
      const body = ctx.renderMarkdown
        ? `<div class="pretty-msg-body md-write-body fold-body${foldCls}"${foldStyle}>${ctx.renderMarkdown(esc(content))}</div>`
        : `<pre class="fold-body${foldCls}" style="${maxH}white-space:pre-wrap;word-break:break-word"><code>${escaped}</code></pre>`
      return `<div class="code-block-wrap code-card${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}
      <div class="code-block-header"><span class="${chipClass}" data-path="${esc(filePath)}" draggable="true"><span class="md-file-chip">${esc(name)}</span></span>${toggleHtml}<span class="code-block-copy" title="Copy">⎘</span></div>
      ${copySourceTemplate(content)}${body}
    </div>`
    }
    const h = ctx?.foldHeights?.write ?? 10
    const shouldFold = foldsPast(lines.length, h)
    const highlighted = (!shouldFold && lang) ? highlightSyntax(escaped, lang) : escaped
    const foldClass = shouldFold ? ' code-collapsed' : ''
    const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
    const langLabel = lang || filePath.split('.').pop() || ''
    const toggleHtml = shouldFold
      ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('pre'),c=p.querySelector('code');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse';if(c.dataset.lang&&!c.dataset.highlighted){c.innerHTML=window._highlightSyntax(c.textContent,c.dataset.lang);c.dataset.highlighted='1'}}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
      : ''
    return `<div class="code-block-wrap code-card${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}
      <div class="code-block-header">${langLabel ? `<span class="code-block-lang">${esc(langLabel)}</span>` : ''}${toggleHtml}<span class="code-block-copy" title="Copy">⎘</span></div>
      ${copySourceTemplate(content)}<pre class="${foldClass}"${foldStyle}><code${lang ? ` data-lang="${esc(lang)}"` : ''}${!shouldFold && lang ? ' data-highlighted="1"' : ''}>${highlighted}</code></pre>
    </div>`
  }

  return ''
}

// --- Deduplication ---

export function dedupTools(toolItems, { separateSteps = false } = {}) {
  const editedFiles = new Set()
  const failedThreadCalls = new Set()
  for (const t of toolItems) {
    // Keep a failed read's start with its result, even if an identical
    // successful read arrived between those two records.
    if (t._toolCallId && toolFailed(t) && semanticOperationKind(t._toolName) === 'thread') {
      failedThreadCalls.add(t._toolCallId)
    }
    if ((t._toolName || '').toLowerCase() === 'edit' && t._toolArg) editedFiles.add(t._toolArg)
  }

  const result = []
  for (let i = 0; i < toolItems.length; i++) {
    const t = toolItems[i]
    const key = t._viewMailboxId ? `view:${t._viewMailboxId}` : (t._toolName || '') + ':' + (t._toolArg || '')
    const operation = semanticOperationDescriptor(t._toolName, t._toolInput, t._toolArg, t.timestamp, t.from)
    const isThread = operation?.kind === 'thread'
    const failedThread = isThread && (toolFailed(t) || failedThreadCalls.has(t._toolCallId))
    const semanticKey = failedThread ? '' : operation?.semanticKey || ''
    const prev = result.length ? result[result.length - 1] : null
    const name = (t._toolName || '').toLowerCase()
    const tIsRead = isReadToolName(t._toolName)
    const tIsImageRead = isImageReadItem(t)
    const sameCall = t._toolCallId
      ? result.find(r => r._toolCallId === t._toolCallId || r._mergedCallIds?.has(t._toolCallId))
      : null
    if (!separateSteps && name === 'read' && editedFiles.has(t._toolArg) && !tIsImageRead) continue
    if (sameCall && sameCall._mergedCallIds?.has(t._toolCallId)) {
      if (t._toolStatus === 'completed' && sameCall._toolStatus !== 'completed') {
        sameCall._toolStatus = 'completed'
        if (t._toolDuration != null) sameCall._toolDuration = t._toolDuration
      }
      mergePrettyResultOntoHost(sameCall, t)
      mergeInlineAttachmentsOntoHost(sameCall, t)
      continue
    }
    if (!separateSteps && tIsRead && prev && isReadToolName(prev._toolName) && !sameCall && tIsImageRead === isImageReadItem(prev) && toolFailed(t) === toolFailed(prev)) {
      const tPath = readToolPathOf(t)
      const prevArgs = prev._mergedArgs || [readToolPathOf(prev)]
      if (tPath && !prevArgs.includes(tPath)) {
        if (!prev._mergedArgs) {
          prev._mergedArgs = [...prevArgs]
          prev._mergedCallIds = new Set(prev._toolCallId ? [prev._toolCallId] : [])
        }
        prev._mergedArgs.push(tPath)
        if (t._toolCallId) prev._mergedCallIds.add(t._toolCallId)
        prev._toolArg = prev._mergedArgs.map(a => (a || '').split('/').pop()).join(', ')
        prev._count++
        mergeInlineAttachmentsOntoHost(prev, t)
        continue
      }
    }
    // A pretty-print result can arrive as a SEPARATE follow-up event after its
    // tool_use (e.g. propose_edit's result lands a batch later, with an unrelated
    // tool call in between). It carries the same tool+arg as the original, so
    // without folding it in here we'd render a duplicate card and only the
    // follow-up would carry the result. Merge onto the first matching tool item
    // regardless of adjacency, then drop the follow-up.
    // A poll of something running elsewhere. The harness checks every 30s for
    // as long as the command runs, so left alone this is one row per check --
    // thirty of them saying nothing, interleaved so adjacency never collapses
    // them. It is one thing happening, so it is one row, and what a reader wants
    // from it is not how many times we asked but how long it has been.
    const waitHandle = t._toolInput?._semanticOutputHandle
    if (waitHandle) {
      const waitKey = t._toolInput?.waitingOn || waitHandle
      const host = result.find(r => r._waitKey === waitKey)
      if (host) {
        host._waitLastTs = t.timestamp || host._waitLastTs
        if (!host._toolInput?.waitingOn && t._toolInput?.waitingOn) {
          host._toolInput = { ...host._toolInput, ...t._toolInput }
        }
        mergePrettyResultOntoHost(host, t)
        if (t._toolStatus === 'completed' || t._toolStatus === 'error' || t._toolStatus === 'cancelled') {
          host._toolStatus = t._toolStatus
        }
        continue
      }
      result.push({
        ...t,
        _key: key,
        _semanticKey: semanticKey,
        _count: 1,
        _waitKey: waitKey,
        _waitFirstTs: t.timestamp,
        _waitLastTs: t.timestamp,
      })
      continue
    }
    if (t._prettyResult && !failedThread) {
      const host = result.find(r => (semanticKey ? r._semanticKey === semanticKey : r._key === key) && !r._prettyResult)
      if (host) { mergePrettyResultOntoHost(host, t); host._count++; if (semanticKey) mergeSemanticInspected(host, t); continue }
    }
    if (semanticKey && !separateSteps) {
      const host = result.find(r => r._semanticKey === semanticKey)
      if (host) {
        host._count++
        mergeSemanticInspected(host, t)
        mergePrettyResultOntoHost(host, t)
        continue
      }
    }
    // The same call's later record, not adjacent because calls interleave: fold
    // it into the row for that call rather than drawing the call twice.
    if (sameCall) {
      const isTerminal = t._toolStatus === 'completed' || t._toolStatus === 'error' || t._toolStatus === 'cancelled'
      const wasStarted = sameCall._toolStatus === 'started'
      if (failedThread && toolFailed(t)) {
        sameCall._toolStatus = 'error'
        if (t._toolDuration != null) sameCall._toolDuration = t._toolDuration
      } else if ((t._toolStatus === 'error' || t._toolStatus === 'cancelled') && !failedThread) {
        sameCall._toolStatus = t._toolStatus
        if (t._toolDuration != null) sameCall._toolDuration = t._toolDuration
      } else if (t._toolStatus === 'completed' && sameCall._toolStatus !== 'completed' && !failedThread) {
        sameCall._toolStatus = 'completed'
        if (t._toolDuration != null) sameCall._toolDuration = t._toolDuration
      }
      const isScheduleWakeup = isScheduleTimerTool(sameCall._toolName)
      if (isTerminal && (sameCall._waitKey || isScheduleWakeup || wasStarted)) {
        if (t._toolArg) sameCall._toolArg = t._toolArg
        if (t._toolInput && !t._toolInput._semanticOutputHandle) {
          sameCall._toolInput = isScheduleWakeup ? { ...(sameCall._toolInput || {}), ...t._toolInput } : t._toolInput
        }
        if (isScheduleWakeup && (sameCall._toolInput?.fired === true || sameCall._toolInput?.cancelled === true || sameCall._toolStatus === 'cancelled')) {
          sameCall._scheduleSettled = true
        }
      }
      mergePrettyResultOntoHost(sameCall, t)
      mergeInlineAttachmentsOntoHost(sameCall, t)
      const keepRecordedError = failedThread && sameCall._toolResult?.error && !t._toolResult?.error
      if (t._toolResult && !keepRecordedError) sameCall._toolResult = t._toolResult
      continue
    }
    // Pair a timer expiry/cancellation notice (often carrying a separate task
    // or step id from the original schedule call) onto its preceding unsettled
    // one-shot timer so each timer renders once instead of set + fired twice.
    if (isScheduleSettlementEvent(t)) {
      let paired = false
      for (let j = result.length - 1; j >= 0; j--) {
        if (canPairScheduleSetAndSettlement(result[j], t)) {
          applyScheduleSettlement(result[j], t)
          paired = true
          break
        }
      }
      if (paired) continue
    }
    // Repeated step-checklist snapshots within one run segment represent ticks
    // of the same live checklist: update the existing row in place rather than
    // printing multiple copies of the same list.
    if (isChecklistTool(t._toolName) && extractChecklistItems(t._toolInput) !== null) {
      const host = result.find(r => isChecklistTool(r._toolName) && extractChecklistItems(r._toolInput) !== null)
      if (host) {
        host._toolName = t._toolName || host._toolName
        host._toolArg = t._toolArg || host._toolArg
        host._toolInput = t._toolInput
        if (t._toolCallId) host._toolCallId = t._toolCallId
        if (t._toolStatus) host._toolStatus = t._toolStatus
        if (t._toolDuration != null) host._toolDuration = t._toolDuration
        if (t._toolResult) host._toolResult = t._toolResult
        if (t.timestamp) host.timestamp = t.timestamp
        mergePrettyResultOntoHost(host, t)
        continue
      }
    }
    // Different thread inputs or separate timer ticks often share the same
    // argument summary. Only the descriptor, same-call ID, or set+settlement
    // pairing above can join them; distinct timer ticks stay intact for
    // groupTimerLoops so the latest live countdown is never dropped.
    if (!isThread && !isScheduleTimerTool(t._toolName) && prev && prev._key === key &&
        (!separateSteps || (!t._toolCallId && t._toolStatus === 'completed' && prev._toolStatus === 'started'))) {
      // One call, not two. Every tool call is recorded when it starts and again
      // when its result lands, with the same name and the same arguments, so
      // counting both is how `x2` came to mean one Bash command. The completion
      // updates the row it belongs to.
      if (t._toolStatus === 'completed' && prev._toolStatus !== 'completed') {
        prev._toolStatus = 'completed'
        if (t._toolDuration != null) prev._toolDuration = t._toolDuration
        // The id arrives with whichever half of the pair carries it.
        if (!prev._toolCallId && t._toolCallId) prev._toolCallId = t._toolCallId
      } else {
        // A fresh start of the same command: a real second call, and the row is
        // in flight again until its own completion arrives.
        prev._count++
        prev._toolStatus = t._toolStatus ?? null
      }
      // Merge prettyResult and uploaded attachments from follow-up event
      mergePrettyResultOntoHost(prev, t)
      mergeInlineAttachmentsOntoHost(prev, t)
    } else {
      result.push({ ...t, _key: key, _semanticKey: semanticKey, _count: 1 })
    }
  }
  return result
}

// --- Main renderer ---

// A delegation and a report each have their card, drawn from the delegate or
// report event. The agent's own call that made it is the same act a second
// time, and dee062c1d drew it with the whole brief, so every Codex delegation
// showed twice. A call that succeeded is left to its card; one that failed
// made no card and stays.
function drawnByItsCard(t) {
  const { toolName, input } = unwrapToolCall(t._toolName, t._toolInput)
  const tool = humanizeToolName(toolName)
  if (tool !== 'delegate' && tool !== 'tlda/report') return false
  if (input?.help) return false
  // Only a call that completed made its card. A started call, or one with no
  // status yet, stays as its row until it completes, and so does a failure
  // (trust review of 47563a7c0: a pending or failed call vanished).
  return t._toolStatus === 'completed' && !t._toolResult?.error
}

function isReasoningItem(t) {
  return Boolean(t?._isReasoning || t?._toolName === '_reasoning' || t?.tool === '_reasoning')
}

function reasoningTextOf(t) {
  return String(t?._reasoning ?? t?._toolArg ?? t?.arg ?? t?.text ?? '').trim()
}

const actions = {
  read: 'Reading', check: 'Checking', find: 'Finding', look: 'Looking', build: 'Building', put: 'Putting',
  run: 'Running', edit: 'Editing', write: 'Writing', add: 'Adding', open: 'Opening', remove: 'Removing',
  search: 'Searching', verify: 'Verifying', update: 'Updating', compare: 'Comparing', list: 'Listing',
  test: 'Testing', measure: 'Measuring', render: 'Rendering', rebuild: 'Rebuilding', inspect: 'Inspecting',
  see: 'Seeing', take: 'Taking', gather: 'Gathering', reread: 'Rereading', fix: 'Fixing', apply: 'Applying',
  confirm: 'Confirming', count: 'Counting', record: 'Recording', locate: 'Locating', try: 'Trying', report: 'Reporting',
  print: 'Printing', rerun: 'Rerunning', keep: 'Keeping', get: 'Getting', show: 'Showing', ask: 'Asking',
  diff: 'Comparing', redraw: 'Redrawing', fetch: 'Fetching', make: 'Making', stop: 'Stopping', move: 'Moving',
  'set up': 'Setting up', rename: 'Renaming', create: 'Creating', survey: 'Surveying', generate: 'Generating',
  finalize: 'Finalizing', extract: 'Extracting', split: 'Splitting', outline: 'Outlining', copy: 'Copying',
  correct: 'Correcting', pull: 'Pulling', trim: 'Trimming', append: 'Appending', restructure: 'Restructuring',
  shorten: 'Shortening', draft: 'Drafting', classify: 'Classifying', give: 'Giving',
}

function firstAction(text) {
  let clause = text.split(/;|:\s|,?\s+then\s/i)[0]
  const next = clause.matchAll(/(?:,\s+(?:and\s+)?|\s+and\s+)(set up\b|\w+)/gi)
  for (const match of next) {
    if (Object.hasOwn(actions, match[1].toLowerCase())) {
      clause = clause.slice(0, match.index)
      break
    }
  }
  return clause.replace(/^(set up\b|\w+)/i, verb => Object.hasOwn(actions, verb.toLowerCase()) ? actions[verb.toLowerCase()] : verb)
}

// A command can also arrive as a description or quoted in a terminal note.
function looksLikeCommand(text) {
  return /^(?:[~./]|\$ |\w+\s+-\w|\w+\(|\x60{3}|~{3})|&&|\|\||\$\(|\bmcp__\w+|\btlda\/\w+\(/.test(text) ||
    /(?:^|\x60)(?:git|rg|ls|cd|cat|grep|sed|awk|bash|zsh|pnpm|npm|node|python3?|qtm-run)\s/.test(text)
}

// A folded Roomy turn shows a description, never the command or its result.
// Keep the whole call in the open card. Only name a file by its last component.
export function roomyActivityLabel(item) {
  const { toolName, input } = unwrapToolCall(item?._toolName, item?._toolInput)
  const tool = humanizeToolName(toolName).toLowerCase().replace(/^tlda\//, '')
  const leaf = path => String(path || '').split(/[\\/]/).filter(Boolean).at(-1) || ''
  const words = value => String(value || '')
    .replace(/(?:^|(?<=\s|[("'\x60]))(?:https?:\/\/|\/?(?:[\w.~-]+[\\/])+|\/)[^\s,;)`]+/g, leaf)
    .replace(/[*\x60]+/g, '').replace(/\s+/g, ' ').trim()
  if (item?._isText || isReasoningItem(item)) {
    const text = item._isText ? String(item._text || '').trim() : reasoningTextOf(item)
    const heading = text.match(/^(?:#{1,6}\s+(.+)|\*\*([^\n]+?)\*\*)/m)
    const sentence = text.match(/^[^\n]*?[.!?;](?=\s|$)/)?.[0].replace(/;$/, '')
    const first = item._isText ? sentence : heading?.[1] || heading?.[2] || sentence || text.split('\n')[0]
    return first && first !== 'No response requested.' && !looksLikeCommand(first) ? words(first) : ''
  }
  const description = bashCardSummary(input)
  if (description && !looksLikeCommand(description) &&
      description !== toolName && description !== input?.cmd) return firstAction(words(description))
  if (isReadToolName(tool)) {
    const name = leaf(readToolPathOf(item))
    if (READ_IMAGE_EXT_RE.test(name) || tool === 'view_image') return 'Looking at a picture'
    return name ? 'Reading ' + name : 'Reading a file'
  }
  if (['edit', 'multiedit', 'filechange', 'write', 'apply_patch'].includes(tool)) {
    const file = leaf(input?.file_path || input?.path || input?.files?.[0])
    return (tool === 'write' ? 'Writing ' : 'Editing ') + (file || 'a file')
  }
  if (['search', 'grep', 'glob', 'websearch'].includes(tool)) {
    const query = words(input?.query || input?.pattern)
    if (tool === 'search' && (/(^|\s)\w+:\S/.test(query) || !query)) return 'Looking back through messages'
    return query ? 'Searching for “' + query + '”' : 'Searching'
  }
  if (tool === 'bash' || tool === 'exec_command') return 'Running a command'
  if (tool === 'bashoutput' || tool === 'codeoutput') return 'Waiting for a result'
  if (tool === 'thread') return 'Reading a conversation'
  if (tool === 'roster') return 'Looking up people'
  if (tool === 'agent') return 'Asking another agent'
  if (tool === 'ref') {
    const ref = words(input?.ref).replace(/^lem:/, 'lemma ').replace(/^eq:/, 'equation ').replace(/[:-]/g, ' ')
    return ref ? 'Looking up ' + ref : 'Looking up a reference'
  }
  if (tool === 'skill') return 'Reading instructions'
  if (tool === 'inbox') return 'Checking messages'
  if (tool === 'compare') return 'Comparing edits'
  if (tool === 'todowrite') return 'Updating the plan'
  if (tool === 'report') return 'Reporting progress'
  if (tool === 'delegate') return 'Assigning work'
  if (tool === 'chat') return 'Sending a message'
  return ''
}

export function renderActivityGroup(group, ctx, { proseFoldId = '', foldReasoningOnly = false, roomyWork = null, liveWork = false } = {}) {
  const { agentLabel, getNickClass, getAgents } = ctx
  const m = group[group.length - 1]
  const nick = agentLabel(m.from)
  const fromCls = getNickClass(m.from)
  const agent = getAgents().find(a => a.id === m.from)
  const ctxPct = m._ctxPct ?? agent?.context_pct
  const ctxHtml = ctxPct != null ? `<span class="activity-ctx">${ctxPct}%</span>` : ''

  const pairedGroup = pairScheduleEventsInGroup(group)
  const segments = []
  let currentTools = []
  for (const t of pairedGroup) {
    if (isReasoningItem(t)) {
      if (!reasoningTextOf(t)) continue
      if (currentTools.length) { segments.push({ type: 'tools', items: currentTools }); currentTools = [] }
      const prevSeg = segments[segments.length - 1]
      if (prevSeg && prevSeg.type === 'reasoning') {
        prevSeg.items.push(t)
      } else {
        segments.push({ type: 'reasoning', items: [t] })
      }
    } else if (t._isText) {
      if (currentTools.length) { segments.push({ type: 'tools', items: currentTools }); currentTools = [] }
      segments.push({ type: 'text', item: t })
    } else if (t._toolName && !drawnByItsCard(t)) {
      currentTools.push(t)
    }
  }
  if (currentTools.length) segments.push({ type: 'tools', items: currentTools })

  let lineNum = 1
  let drawnTexts = 0
  let drewTools = false
  let hasFoldableText = false
  let latestProseLine = ''
  let drewReasoning = false
  let latestThoughtLabel = ''
  let liveActivityAt = 0
  const reasoningLines = ctx?.foldHeights?.reasoning ?? 3
  const detailHtml = segments.map((seg, segIndex) => {
    if (seg.type === 'reasoning') {
      const fullText = seg.items.map(reasoningTextOf).filter(Boolean).join('\n').trim()
      if (!fullText || isFullyMarked(fullText)) return ''
      drewReasoning = true
      let totalThinkingMs = 0
      for (const item of seg.items) {
        liveActivityAt = Math.max(liveActivityAt, item._liveActivityReceivedAt || 0)
        const d = Number(item._thinkingDurationMs ?? item.thinkingDurationMs ?? item._toolDuration)
        if (Number.isFinite(d) && d > 0) totalThinkingMs += d
      }
      const thoughtDur = totalThinkingMs > 0 ? formatActivityDuration(totalThinkingMs) : ''
      const thoughtHeader = thoughtDur ? `<div class="reasoning-header">Thought for ${esc(thoughtDur)}</div>` : ''
      if (thoughtDur) latestThoughtLabel = `Thought for ${thoughtDur}`
      drawnTexts++
      const allLines = fullText.split('\n')
      const body = ctx.renderMarkdown ? ctx.renderMarkdown(esc(fullText)) : esc(fullText)
      const first = seg.items[0]
      const foldId = first._dbId ?? first._tempId ?? (first.timestamp && `${first.from}:${first.timestamp}`)
      const reasoningBlockId = `r:${foldId || segIndex}`
      // Folded like every other kind, at the reader's limit (Preferences, Tool
      // output & cards; 0 = never). The character limit keeps the 80 characters
      // a line the default of 3 lines / 240 characters always meant.
      if (!foldsPastText(fullText, { lines: reasoningLines, chars: reasoningLines * 80 })) {
        return `<div class="activity-reasoning-block" data-block-id="${esc(reasoningBlockId)}">${thoughtHeader}<div class="reasoning-body">${body}</div></div>`
      }
      hasFoldableText = true
      const previewText = allLines.length > reasoningLines ? allLines.slice(0, reasoningLines).join('\n') : `${fullText.slice(0, reasoningLines * 80)}…`
      const previewBody = ctx.renderMarkdown ? ctx.renderMarkdown(esc(previewText)) : esc(previewText)
      return `<div class="activity-reasoning-block activity-reasoning-folded fold-collapsible" data-block-id="${esc(reasoningBlockId)}" data-fold-id="${esc(String(foldId ?? ''))}" style="--fold-lines:${reasoningLines}">`
        + foldCollapseShell('reasoning')
        + thoughtHeader
        + `<div class="reasoning-body reasoning-short">${previewBody}</div>`
        + `<div class="reasoning-body reasoning-full" style="display:none">${body}</div>`
        + `<button type="button" class="pretty-msg-expand reasoning-expand" onclick="var p=this.parentElement;p.classList.remove('activity-reasoning-folded');p.querySelector('.reasoning-short').style.display='none';p.querySelector('.reasoning-full').style.display='';this.style.display='none'">▸ show all (${allLines.length} lines)</button>`
        + `</div>`
    }
    if (seg.type === 'text') {
      const t = seg.item
      const fullText = (t._text || '')
        .replace(/<(?:task-notification|system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)[^>]*>[\s\S]*?<\/(?:task-notification|system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)>/g, '')
        .trim()
      const textBlockId = `t:${t._dbId ?? t._tempId ?? (t.timestamp ? `${t.from}:${t.timestamp}` : segIndex)}`
      if (fullText.includes('[Request interrupted by user]')) {
        drawnTexts++
        return `<div class="activity-status-badge interrupt-badge" data-block-id="${esc(textBlockId)}">⏸ interrupted</div>`
      }
      if (isFullyMarked(fullText)) return ''
      // Render what the agent actually SAID/thought as markdown (code fences,
      // lists, math) — same renderer as every other rich block in this file —
      // instead of raw escaped text. This is the agent-terminal rendering people
      // rely on when an agent dumps code/thinking instead of chatting. KEEP the
      // fixed-height `scrollable` cap on long blocks: removing it let a single
      // block balloon to ~26000px, whose massive reflow destabilized the chat
      // scroll. Long blocks scroll within their own box; markdown still renders.
      // renderMarkdown expects esc()'d input.
      const long = foldsPastText(fullText, { lines: 12, chars: 800 })
      const body = resolveInlineAttachments(fullText, t._inlineAttachments || [], ctx.renderMarkdown || (text => text), t)
      if (!fullText) return ''
      if (long || foldsPastText(fullText, { lines: reasoningLines, chars: reasoningLines * 80 })) {
        hasFoldableText = true
      }
      if (proseFoldId) latestProseLine = fullText.slice(fullText.lastIndexOf('\n') + 1).trim()
      liveActivityAt = Math.max(liveActivityAt, t._liveActivityReceivedAt || 0)
      drawnTexts++
      return `<div class="activity-text-block${long ? ' scrollable' : ''}" data-block-id="${esc(textBlockId)}"><div class="pretty-msg-body">${body}</div></div>`
    }
    // In an open Roomy turn each step keeps its own caption and result.
    const deduped = dedupTools(seg.items, { separateSteps: !!roomyWork })
    if (deduped.length > 0) drewTools = true
    const renderToolEntry = t => {
      const num = lineNum++
      const taskCall = taskCallDescriptor(t)
      if (taskCall) {
        const descriptor = esc(JSON.stringify({ kind: 'task-call', call: taskCall }))
        const taskKey = esc(`task-call:${taskCall.callId || taskCall.eventId || taskCall.timestamp || ''}`)
        return `<div class="semantic-operation-body task-call-operation" data-semantic-key="${taskKey}" data-semantic-operation="${descriptor}">${renderTaskCallCard(taskCall, ctx, { loading: true })}</div>`
      }
      // apply_proposal: don't redraw the whole diff (the propose card already
      // showed it). A compact "✓ edit applied" line + a reference to the
      // proposal keeps chat light; hover the reference to see what landed.
      if ((t._toolName || '').toLowerCase().endsWith('apply_proposal')) {
        const pid = t._toolInput?.id || ''
        return `<div class="tool-line tool-apply-line" data-line="${num}" data-tool-name="${esc(t._toolName || '')}">`
          + `<span class="tool-linenum">${num}</span>`
          + `<span class="apply-check">✓</span>`
          + `<span class="apply-text">edit applied</span>`
          + (pid ? `<span class="apply-ref" data-token="«${esc(pid)}#proposal:${esc(pid)}»">${esc(pid)}</span>` : '')
          + `</div>`
      }
      const isScheduleWakeup = isScheduleTimerTool(t._toolName)
      if (isScheduleWakeup && !toolFailed(t) && (t._prettyResult || t._toolInput)) {
        const foldId = t._toolCallId || t._dbId || t._tempId || (t.timestamp && `${t.from}:${t.timestamp}`)
        const info = extractScheduleInfo(t._prettyResult || '', t._toolInput, t.timestamp, { status: t._toolStatus, result: t._toolResult })
        return `<div class="tool-line tool-line-schedule tool-pretty-result tool-pretty-schedule"${info.liveFireAt ? ` data-fire-at="${info.liveFireAt}"` : ''}${t._toolCallId ? ` data-tool-id="${esc(String(t._toolCallId))}"` : ''} data-fold-id="${esc(String(foldId ?? ''))}" data-line="${num}" data-tool-name="${esc(t._toolName || '')}">`
          + `<span class="drag-handle" title="Drag tool call"></span>`
          + `<span class="tool-linenum">${num}</span>`
          + renderScheduleInnerHtml(info)
          + `</div>`
      }
      const isTerminal = t._toolStatus === 'completed' || t._toolStatus === 'error' || t._toolStatus === 'cancelled'
      const isInFlightWait = !isTerminal && !t._prettyResult && !isScheduleWakeup
        && (t._toolStatus === 'started' || Boolean(t._waitKey))
      // Explicit poll-waiting rows (e.g. Codex CodeOutput/BashOutput polling a
      // background cell/session) name the parent call and carry an
      // inline `waiting · Ns` badge instead of repeating "Waiting for output".
      const isExplicitPollWait = isInFlightWait
        && Boolean(t._waitKey)
        && !t._toolInput?.command
        && !String(t._toolInput?._semanticOutputHandle || '').startsWith('agy-step:')
      if (isExplicitPollWait) {
        const since = Date.parse(t._waitFirstTs || t.timestamp || '') || Date.now()
        const subject = roomyWork ? 'Waiting for a result' : t._toolInput?.waitingOn || t._toolName || ''
        return `<div class="tool-line tool-waiting-row" data-line="${num}" data-tool-name="${esc(t._toolName || '')}">`
          + `<span class="drag-handle" title="Drag tool call"></span>`
          + `<span class="tool-linenum">${num}</span>`
          + `<span class="waiting-subject" title="${esc(subject)}">${esc(subject)}</span>`
          + `<span class="tool-waiting-badge" data-waiting-since="${since}">waiting · <span class="waiting-elapsed">${esc(waitingElapsedLabel(since, historyNow()))}</span></span>`
          + `</div>`
      }
      const countHtml = t._count > 1 ? `<span class="tool-count">×${t._count}</span>` : ''
      const toolNameRaw = t._toolName || ''
      const isSkill = toolNameRaw === 'Skill'
      // The top row of a tool call card is the call. It used to be the daemon's
      // `arg` — one value off a first-hit chain (`file_path || command || pattern
      // || …`) with its parameter name dropped, so a Read lost its offset and
      // limit and a thread(), whose parameters that chain names none of, drew as
      // the bare word `mcp__tlda__thread`. The top row says what the call was:
      // function and arguments. `_mergedArgs` means dedupTools folded several
      // reads into this row and rewrote `_toolArg` to their basenames;
      // `_toolInput` is only the first one's, so the merged list is the truthful
      // call there.
      let arg = t._mergedArgs ? esc(t._toolArg || '') : esc(toolCallArgs(t._toolInput, t._toolArg))
      const normTool = normalizedToolName(toolNameRaw)
      let displayName = (normTool === 'spawn-mailbox' || normTool === 'mint-mailbox' || normTool.endsWith('/spawn-mailbox') || normTool.endsWith('/mint-mailbox'))
        ? 'mint-mailbox'
        : toolNameRaw
      let detail = t._toolDetail ? `<div class="tool-detail">${esc(t._toolDetail)}</div>` : ''
      // Skill tool: render as an ordinary tool card — surface *which* skill is
      // running as the argument (no special icon or color).
      if (isSkill) {
        const skillName = t._toolInput?.skill || ''
        const skillArgs = t._toolInput?.args || ''
        arg = skillName ? esc(skillName) : arg
        detail = skillArgs ? `<div class="tool-detail">${esc(skillArgs)}</div>` : ''
      }
      const tnLower = (t._toolName || '').toLowerCase()
      // A propose_edit carries the same {old_string,new_string} triple as Edit,
      // so it renders as the same diff card — flagged tentative (not yet applied).
      const isPropose = tnLower.endsWith('propose_edit') && t._toolInput?.old_string && t._toolInput?.new_string
      const canonicalDisplay=t._toolInput?.canonical_source?.scope||t._toolInput?.canonical_source?.display
      const canonicalEdit=['edit','write','multiedit'].includes(tnLower)&&canonicalDisplay
      const regionTransferInput = regionTransferEditInput(tnLower, t._toolInput, t._prettyResult)
      const renderInput=regionTransferInput||(canonicalEdit?{...t._toolInput,file_path:t._toolInput.canonical_source.file,old_string:canonicalDisplay.old_source||'',new_string:canonicalDisplay.new_source||''}:t._toolInput)
      const isEdit = Boolean(regionTransferInput)||((tnLower === 'edit' || isPropose) && t._toolInput?.old_string && t._toolInput?.new_string)||canonicalEdit
      const isUnifiedEdit = tnLower === 'edit' && typeof t._toolInput?.diff === 'string' && t._toolInput.diff.trim()
      const codeCardHtml = roomyWork && tnLower === 'exec_command' && t._toolInput?.cmd
        ? renderCodeCard('Bash', { command: t._toolInput.cmd }, ctx, { omitComments: true })
        : renderCodeCard(t._toolName, t._toolInput, ctx, { omitComments: !!roomyWork })
      const resultEdits = !codeCardHtml && Array.isArray(t._toolResult?.edits)
        ? t._toolResult.edits.filter(e => e?.diff)
        : []
      const hasDiff = (isEdit || isUnifiedEdit || resultEdits.length > 0) ? ' has-diff' : ''
      // The propose result text ("**Proposal proposal-1** …") carries the id the
      // matching apply_proposal references; stamp it on the card so the apply
      // line's hover can find this card in the DOM by `data-proposal-id`.
      const proposalId = isPropose
        ? (String(t._prettyResult || '').match(/proposal-[\w-]+/)?.[0] || '')
        : ''
      const diffHtml = isEdit
        ? renderEditDiff(renderInput, ctx, { isPropose, proposalId, badge:renderInput?.canonical_source?.ambiguous?'ambiguous':'' })
        : resultEdits.length > 0
          ? resultEdits.map(edit => renderUnifiedEditDiff({ file_path: edit.file, diff: edit.diff }, ctx)).join('')
          : (isUnifiedEdit ? renderUnifiedEditDiff(t._toolInput, ctx) : '')
      const cmd = toolToCommand(t._toolName, t._toolInput)
      const cmdAttr = cmd ? ` data-cmd="${esc(cmd)}"` : ''
      const isBashCodeCard = tnLower === 'bash' && Boolean(codeCardHtml)
      const bashSummary = isBashCodeCard && !roomyWork ? bashCardSummary(t._toolInput) : ''
      const bashSummaryHtml = bashSummary ? `<span class="tool-bash-summary" title="${esc(bashSummary)}">${esc(bashSummary)}</span>` : ''
      const copyBtn = isBashCodeCard
        ? `<span class="code-block-copy tool-line-copy" title="Copy command">⎘</span>`
        : (cmd ? `<span class="tool-copy" title="Copy command">⎘</span>` : '')
      const showArg = arg && !codeCardHtml && (!roomyWork || t._inlineAttachments?.length)
      const taskAct = taskCallActLine(t._toolName, t._toolInput, t._resultTaskId)
      if (taskAct) arg = esc(taskAct)
      const resultAct = (taskAct || t._mergedArgs) ? '' : (resultActLine(t._toolResult) || fileToolActLine(t._toolName, t._toolInput))
      if (resultAct) arg = esc(resultAct)
      const attachmentArgs = html => html.replace(/\{\{att:(\d+)\}\}/g, (_, idx) => attachmentTokenHtml(t, t._inlineAttachments, idx).html)
      arg = attachmentArgs(arg)
      const shortArgRaw = (!t._mergedArgs && !isSkill && !taskAct && !resultAct) ? toolCallArgs(t._toolInput, t._toolArg) : ''
      const fullArgRaw = shortArgRaw ? toolCallFullArgs(t._toolInput, t._toolArg) : ''
      const isArgShortened = Boolean(showArg && shortArgRaw && fullArgRaw && fullArgRaw !== shortArgRaw && shortArgRaw.includes('…'))
      const expandLineAttrs = isArgShortened
        ? ` data-short-arg="${esc(shortArgRaw)}" data-full-arg="${esc(fullArgRaw)}" data-short-arg-html="${esc(attachmentArgs(esc(shortArgRaw)))}" data-full-arg-html="${esc(attachmentArgs(esc(fullArgRaw)))}" onclick="if(event.target.closest('.fold-collapse-shell'))return;if(event.target.closest('.ref-chip'))return;var a=this.querySelector('.tool-arg');if(a&&this.hasAttribute('data-full-arg')){var exp=this.classList.toggle('tool-line-expanded');a.innerHTML=exp?this.getAttribute('data-full-arg-html'):this.getAttribute('data-short-arg-html')}"`
        : ''
      const durationStr = isInFlightWait
        ? ''
        : (formatActivityDuration(t._toolDuration ?? t.duration) || resultLineDurationString(t._toolResult?.line))
      const durationHtml = durationStr ? `<span class="tool-duration">${esc(durationStr)}</span>` : ''
      const waitingBadgeHtml = isInFlightWait
        ? (() => {
            const since = Date.parse(t._waitFirstTs || t.timestamp || '') || Date.now()
            return `<span class="tool-waiting-badge" data-waiting-since="${since}">waiting · <span class="waiting-elapsed">${esc(waitingElapsedLabel(since, historyNow()))}</span></span>`
          })()
        : ''
      const failed = toolFailed(t)
      const foldId = t._toolCallId || t._dbId || t._tempId || (t.timestamp && `${t.from}:${t.timestamp}`)
      const checklistItems = isChecklistTool(t._toolName) ? extractChecklistItems(t._toolInput) : null
      if (checklistItems !== null) {
        const doneCount = checklistItems.filter(item => item.status === 'completed').length
        const explanation = typeof t._toolInput?.explanation === 'string'
          ? t._toolInput.explanation.replace(/\s+/g, ' ').trim()
          : ''
        const explanationHtml = explanation
          ? `<span class="tool-bash-summary" title="${esc(explanation)}">${esc(explanation)}</span>`
          : ''
        const checklistResultHtml = renderResultDigest(t._toolResult, ctx, failed, '', { isChecklist: true })
        return `<div class="tool-line tool-line-checklist${failed ? ' tool-failed' : ''}"${t._toolCallId ? ` data-tool-id="${esc(String(t._toolCallId))}"` : ''} data-fold-id="${esc(String(foldId ?? ''))}" data-line="${num}" data-tool-name="${esc(t._toolName || '')}">`
          + `<span class="drag-handle" title="Drag tool call"></span>`
          + `<span class="tool-linenum">${num}</span>`
          + `<span class="tool-name">Checklist</span>`
          + `<span class="tool-sep">·</span>`
          + `<span class="tool-checklist-progress">${doneCount}/${checklistItems.length}</span>`
          + explanationHtml
          + waitingBadgeHtml
          + durationHtml
          + `</div>`
          + renderChecklistItemsHtml(checklistItems)
          + checklistResultHtml
      }
      if (isManageTaskTool(t._toolName)) {
        const { label, target } = manageTaskPresentation(t._toolInput)
        const manageResultHtml = renderResultDigest(t._toolResult, ctx, failed)
        return `<div class="tool-line tool-line-manage-task${failed ? ' tool-failed' : ''}"${t._toolCallId ? ` data-tool-id="${esc(String(t._toolCallId))}"` : ''} data-fold-id="${esc(String(foldId ?? ''))}" data-line="${num}" data-tool-name="${esc(t._toolName || '')}">`
          + `<span class="drag-handle" title="Drag tool call"></span>`
          + `<span class="tool-linenum">${num}</span>`
          + `${countHtml}`
          + `<span class="tool-name">${esc(label)}</span>`
          + (target ? `<span class="tool-sep">·</span> <span class="tool-manage-task-target" title="${esc(target)}">${esc(target)}</span>` : '')
          + waitingBadgeHtml
          + durationHtml
          + `</div>`
          + manageResultHtml
      }
      if (isInvokeSubagentTool(t._toolName)) {
        const role = String(t._toolInput?.Role ?? t._toolInput?.role ?? '').trim()
        const typeName = String(t._toolInput?.TypeName ?? t._toolInput?.typeName ?? t._toolInput?.type_name ?? '').trim()
        const model = String(t._toolInput?.Model ?? t._toolInput?.model ?? '').trim()
        const workspace = String(t._toolInput?.Workspace ?? t._toolInput?.workspace ?? '').trim()
        const metaParts = []
        if (typeName && typeName.toLowerCase() !== role.toLowerCase()) metaParts.push(typeName)
        if (model && model !== 'inherit') metaParts.push(model)
        if (workspace && workspace !== 'inherit') metaParts.push(workspace)
        const metaHtml = metaParts.map(part => `<span class="tool-subagent-meta">${esc(part)}</span>`).join('')
        const childAgent = findWrappedSubagent(t, ctx)
        const childLinkHtml = childAgent
          ? (() => {
              const childCls = ctx.getNickClass ? ctx.getNickClass(childAgent.id) : ''
              const childName = childAgent.name || childAgent.friendly_name || childAgent.id
              const childLabel = ctx.agentLabel ? ctx.agentLabel(childAgent.id) : childName
              return `<span class="tool-subagent-link"><span class="agent-nick ${esc(childCls)}" data-agent-id="${esc(childAgent.id)}" data-agent-name="${esc(childName)}">${esc(childLabel)}</span></span>`
            })()
          : ''
        const briefHtml = renderSubagentBriefHtml(t, ctx)
        const subagentResultHtml = renderResultDigest(t._toolResult, ctx, failed, '', { isSubagent: true })
        return `<div class="tool-line tool-line-subagent${failed ? ' tool-failed' : ''}"${t._toolCallId ? ` data-tool-id="${esc(String(t._toolCallId))}"` : ''} data-fold-id="${esc(String(foldId ?? ''))}" data-line="${num}" data-tool-name="${esc(t._toolName || '')}">`
          + `<span class="drag-handle" title="Drag tool call"></span>`
          + `<span class="tool-linenum">${num}</span>`
          + `${countHtml}`
          + `<span class="tool-name">${roomyWork ? esc(roomyActivityLabel(t) || 'Asking another agent') : 'Subagent'}</span>`
          + (role ? `<span class="tool-sep">·</span> <span class="tool-subagent-role">${esc(role)}</span>` : '')
          + metaHtml
          + childLinkHtml
          + waitingBadgeHtml
          + durationHtml
          + `</div>`
          + briefHtml
          + subagentResultHtml
      }
      // For a propose_edit the diff card already shows the change; its result text
      // ("**Proposal proposal-N**…") is only consumed to extract the id above, so
      // don't also render it as a raw result block under the card.
      // A semantic operation renders from the call, not from the transcript the
      // agent was handed: the descriptor carries the arguments, so the view
      // re-reads the messages out of the database and nothing is truncated in
      // transit.
      const semanticKind = semanticOperationKind(t._toolName)
      const prettyHtml = semanticKind
        ? renderSemanticOperationResult(t._toolName, '', ctx, t._toolInput, t.timestamp, t._toolArg, t.from)
        : (isScheduleWakeup && !failed && (t._prettyResult || t._toolInput))
          ? renderScheduleResult(t._prettyResult || '', t._toolInput, t.timestamp, { status: t._toolStatus, result: t._toolResult })
          : (t._prettyResult && !isPropose && !regionTransferInput)
            ? renderPrettyResult(t._toolName, t._prettyResult, ctx, t._toolInput, t.timestamp, t._toolArg, t._inlineAttachments, failed)
            : ''
      const resultHtml = (prettyHtml && isScheduleWakeup && !failed)
        ? ''
        : renderResultDigest(t._toolResult, ctx, failed, prettyHtml && isDelegationHelpCall(t._toolName, t._toolInput) ? t._prettyResult : '', { isBash: tnLower === 'bash' })
      const readImagesHtml = renderReadImagePreviews(t, foldId ?? num, failed)
      return `<div class="tool-line${isBashCodeCard ? ' tool-line-bash' : ''}${hasDiff}${failed ? ' tool-failed' : ''}${isArgShortened ? ' tool-line-expandable fold-collapsible' : ''}"${cmdAttr}${t._toolCallId ? ` data-tool-id="${esc(String(t._toolCallId))}"` : ''} data-fold-id="${esc(String(foldId ?? ''))}" data-line="${num}" data-tool-name="${esc(t._toolName || '')}" data-tool-arg="${esc(t._toolArg || '')}"${expandLineAttrs}>`
        + (isArgShortened ? foldCollapseShell('tool-line') : '')
        + `<span class="drag-handle" title="Drag tool call"></span>`
        + `<span class="tool-linenum">${num}</span>`
        + `${countHtml}`
        + `<span class="tool-name">${esc(roomyWork ? roomyActivityLabel(t) || 'Thinking' : displayName)}</span>`
        + bashSummaryHtml
        + (showArg ? `<span class="tool-sep">:</span> <span class="tool-arg">${arg}</span>` : '')
        + waitingBadgeHtml
        + durationHtml
        + detail
        + copyBtn
        + `</div>`
        + diffHtml
        + codeCardHtml
        + readImagesHtml
        + resultHtml
        + prettyHtml
    }
    const entries = groupTimerLoops(deduped)
    const toolLines = entries.map(entry => {
      if (entry._scheduleLoop) {
        const firstTimer = entry.timers[0]
        const latestTimer = entry.timers[entry.timers.length - 1]
        const firstNum = lineNum
        const innerHtml = entry.items.map(renderToolEntry).join('')
        const loopSeed = firstTimer._toolCallId || firstTimer._dbId || firstTimer._tempId || (firstTimer.timestamp && `${firstTimer.from}:${firstTimer.timestamp}`) || firstNum
        const loopFoldId = `timer-loop:${loopSeed}`
        const latestInfo = extractScheduleInfo(latestTimer._prettyResult || '', latestTimer._toolInput, latestTimer.timestamp, { status: latestTimer._toolStatus, result: latestTimer._toolResult })
        let totalWaitSec = 0
        for (const tm of entry.timers) {
          const ti = extractScheduleInfo(tm._prettyResult || '', tm._toolInput, tm.timestamp, { status: tm._toolStatus, result: tm._toolResult })
          if (ti.delaySec > 0) totalWaitSec += ti.delaySec
        }
        const totalWaitLabel = formatTimerSpan(totalWaitSec)
        const checkCount = entry.items.length - entry.timers.length
        const loopMeta = [totalWaitLabel, checkCount > 0 ? `${checkCount} ${checkCount === 1 ? 'check' : 'checks'}` : ''].filter(Boolean).join(', ')
        return `<div class="schedule-loop" data-fold-id="${esc(loopFoldId)}" data-block-id="${esc(loopFoldId)}">`
          + `<div class="tool-line tool-line-schedule tool-pretty-result tool-pretty-schedule schedule-loop-summary"${latestInfo.liveFireAt ? ` data-fire-at="${latestInfo.liveFireAt}"` : ''} data-line="${firstNum}" data-tool-name="${esc(latestTimer._toolName || 'ScheduleWakeup')}">`
          + `<span class="drag-handle" title="Drag tool call"></span>`
          + `<span class="tool-linenum">${firstNum}</span>`
          + `<button type="button" class="schedule-loop-toggle" aria-expanded="false" title="Expand ${entry.timers.length} timer ticks">`
          + `<span class="schedule-loop-chevron" aria-hidden="true">▸</span>`
          + `<span class="schedule-icon" aria-hidden="true">⏱</span>`
          + `<span class="schedule-loop-count">${entry.timers.length}×</span>`
          + (loopMeta ? `<span class="schedule-at">(${esc(loopMeta)})</span>` : '')
          + `</button>`
          + `<span class="schedule-time">${esc(latestInfo.timeLabel)}</span>`
          + (latestInfo.fireTime ? `<span class="schedule-at">@ ${esc(latestInfo.fireTime)}</span>` : '')
          + latestInfo.condHtml
          + (latestInfo.reasonText ? `<span class="schedule-reason">— ${esc(latestInfo.reasonText)}</span>` : '')
          + `</div>`
          + `<div class="schedule-loop-items" style="display:none">${innerHtml}</div>`
          + `</div>`
      }
      return renderToolEntry(entry)
    }).join('')
    const cardId = stableId('tr', group[0]?._dbId ?? group[0]?._tempId ?? group[0]?.timestamp ?? '', segIndex)
    return `<div class="tool-run-card" data-card-id="${cardId}">
      <div class="tool-run-body">${toolLines}</div>
    </div>`
  }).join('')

  // The rows the card draws, counted once they are drawn: tool rows after
  // dedupTools merges repeats, text blocks that are not empty or fully marked,
  // and no delegate or report call left to its card.
  const drawnCount = drawnTexts + (lineNum - 1)
  // Nothing drawn (only stripped harness tags, say) is no card at all.
  if (drawnCount === 0) return ''
  const badge = `<span class="activity-badge">`
    + `<span class="activity-agent ${fromCls}">${esc(nick)}</span> `
    + (drawnCount > 1 ? `<span class="activity-count">${drawnCount}</span> ` : '')
    + ctxHtml
    + `</span>`

  const latency = m._activityLatency || {}
  const latencyAttrs = [
    ['data-jsonl-ts', latency.jsonlTs || group[0].timestamp || ''],
    ['data-daemon-received-at-ms', latency.daemonReceivedAtMs],
    ['data-daemon-sent-at-ms', latency.daemonSentAtMs],
    ['data-server-received-at-ms', latency.serverReceivedAtMs],
    ['data-server-broadcast-queued-at-ms', latency.serverBroadcastQueuedAtMs],
    ['data-browser-received-at-ms', latency.browserReceivedAtMs],
    ['data-browser-render-queued-at-ms', latency.browserRenderQueuedAtMs],
  ]
    .filter(([, value]) => value != null && value !== '')
    .map(([name, value]) => ` ${name}="${esc(String(value))}"`)
    .join('')
  const shouldFoldCard = drewTools || drawnTexts > 1 || hasFoldableText
  const foldSummary = roomyWork ?? (shouldFoldCard
    ? (latestProseLine || (proseFoldId && foldReasoningOnly && drewReasoning ? (latestThoughtLabel || 'Thinking') : ''))
    : '')
  const foldAttrs = foldSummary ? ` data-fold-id="${esc(proseFoldId)}" data-live-activity-at="${liveActivityAt}"` : ''
  const foldClass = foldSummary ? ' activity-prose-fold fold-collapsible collapsed' + (roomyWork ? ' roomy-work' : '') : ''
  const header = foldSummary ? `<button type="button" class="activity-header" aria-expanded="false"${roomyWork ? ' data-follow-on-collapse' : ''}>
      <span class="activity-expand" aria-hidden="true"></span>
      ${roomyWork ? '' : '<span class="activity-expand-label">Expand activity</span>'}
      <span class="activity-latest-prose${liveWork ? ' roomy-live' : ''}">${esc(foldSummary)}</span>
    </button>` : ''
  return `<div class="chat-activity-card${foldClass}"${foldAttrs} data-agent="${esc(m.from)}" data-ts="${esc(group[0].timestamp || '')}" data-msg-id="${esc(String(m._dbId || ''))}"${latencyAttrs}>
    ${foldSummary ? foldCollapseShell('activity-prose') : ''}
    <div class="drag-handle" title="Drag"></div>
    ${header}
    <div class="activity-detail">${badge}<div class="activity-detail-inner">${detailHtml}</div></div>
  </div>`
}
