/**
 * Shared UI error capture and reporting helper.
 *
 * User-visible error banners across Edits, History, Outline, and Index surfaces
 * call `reportUiError(...)` so every failure lands in `~/.config/tlda/client.log`
 * (via `src/logger.ts` → `POST /api/log`) with structured context, without the
 * reader having to screenshot an alert banner to prove it happened.
 *
 * Designed to be safely importable from any UI surface (including Stream 5
 * consumers such as `TexOutlineView` and `App`), deduplicated within a short
 * window so re-renders or retry loops never flood `client.log`, and guaranteed
 * never to throw inside a catch/error path.
 */
import { log } from '../logger'

export interface ReportUiErrorOptions {
  /** Subsystem surface showing the alert, e.g. `'edits'`, `'history'`, `'outline'`, `'index'`. */
  surface: string
  /** Concrete operation that failed, e.g. `'load-slots'`, `'apply-passage'`, `'critique'`. */
  action: string
  /** Error object or plain failure text. */
  error: unknown
  /** Optional structured diagnostics (project, file, slotId, status, format, etc.). */
  context?: Record<string, unknown>
  /** Defaults to `'error'`. */
  level?: 'warn' | 'error'
}

export interface RecordedUiError {
  ts: number
  surface: string
  action: string
  level: 'warn' | 'error'
  message: string
  status?: number
  context: Record<string, unknown>
}

const DEDUPE_WINDOW_MS = 60_000
const DEDUPE_MAX_KEYS = 100
const RING_MAX = 50

const seenAt = new Map<string, number>()
const recent: RecordedUiError[] = []

function extractMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || 'Unknown error'
  if (typeof error === 'string') return error.trim() || 'Unknown error'
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return ((error as { message: string }).message).trim() || 'Unknown error'
  }
  return String(error ?? 'Unknown error')
}

function extractStatus(error: unknown, context?: Record<string, unknown>): number | undefined {
  const fromErr = error && typeof error === 'object' && 'status' in error ? Number((error as { status?: unknown }).status) : NaN
  if (Number.isFinite(fromErr) && fromErr > 0) return fromErr
  const fromCtx = context && 'status' in context ? Number(context.status) : NaN
  if (Number.isFinite(fromCtx) && fromCtx > 0) return fromCtx
  return undefined
}

function trimDedupeMap() {
  while (seenAt.size > DEDUPE_MAX_KEYS) {
    const oldest = seenAt.keys().next().value
    if (oldest === undefined) break
    seenAt.delete(oldest)
  }
}

export interface UiErrorSink {
  warn: (ns: string, msg: string, data?: Record<string, unknown>) => void
  error: (ns: string, msg: string, data?: Record<string, unknown>) => void
}

let activeSink: UiErrorSink = log

/** Override the log sink in unit tests; pass `null` to restore `src/logger.ts`. */
export function setUiErrorSinkForTests(sink: UiErrorSink | null) {
  activeSink = sink ?? log
}

/** Clear deduplication and recent error ring (unit tests). */
export function resetUiErrorReportingForTests() {
  seenAt.clear()
  recent.length = 0
}

/** Recent UI errors recorded in this tab (newest last), useful for diagnostics and tests. */
export function getRecentUiErrors(): readonly RecordedUiError[] {
  return [...recent]
}

/**
 * Record a user-visible UI error to `client.log` with structured context,
 * returning the normalized display message. Never throws.
 */
export function reportUiError(options: ReportUiErrorOptions): string {
  const { surface, action, error, context = {}, level = 'error' } = options
  const message = extractMessage(error)
  const status = extractStatus(error, context)
  const project = typeof context.project === 'string' ? context.project : ''
  const dedupeKey = `${surface}\0${action}\0${project}\0${status ?? ''}\0${message}`
  const now = Date.now()
  const last = seenAt.get(dedupeKey)
  if (last !== undefined && now - last < DEDUPE_WINDOW_MS) {
    return message
  }
  seenAt.set(dedupeKey, now)
  trimDedupeMap()

  const payload: Record<string, unknown> = {
    surface,
    action,
    ...context,
    ...(status !== undefined ? { status } : {}),
    ...(error instanceof Error && error.name && error.name !== 'Error' ? { errorName: error.name } : {}),
  }

  const record: RecordedUiError = { ts: now, surface, action, level, message, status, context: payload }
  recent.push(record)
  if (recent.length > RING_MAX) recent.splice(0, recent.length - RING_MAX)

  try {
    const label = `[${surface}:${action}] ${message}`
    if (level === 'warn') activeSink.warn('ui-error', label, payload)
    else activeSink.error('ui-error', label, payload)
  } catch {
    // Error reporting must never throw from inside a failure handler.
  }

  return message
}
