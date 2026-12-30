/**
 * Shared reactive store for lightweight project Edits status
 * (`GET /api/projects/:name/passage-options?summary=1`).
 *
 * Powers both the bottom-left `Edits · N` toggle pill and live status badges on
 * `compare()` chat cards without duplicating requests or triggering historical
 * Git version reads when the Edits column is closed.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { STORE_HTTP } from '../activeConfig'
import { reportUiError } from '../lib/reportUiError'
import { listenToProjectEvents } from '../projectEvents'
import { buildSummaryFromSlots } from './editsSlots'
import type { PassageOptionsSummaryResponse, PassageSlot } from './types'

export { buildSummaryFromSlots }

const REFETCH_MS = 150
const IDLE_TEARDOWN_MS = 500

interface Entry {
  summary: PassageOptionsSummaryResponse | null
  listeners: Set<() => void>
  stopEvents: (() => void) | null
  timer: ReturnType<typeof setTimeout> | null
  teardownTimer: ReturnType<typeof setTimeout> | null
  generation: number
  inFlight: boolean
}

const entries = new Map<string, Entry>()

function summaryUrl(project: string): string {
  return `${STORE_HTTP}/api/projects/${encodeURIComponent(project)}/passage-options?summary=1`
}

function notify(entry: Entry) {
  for (const listener of entry.listeners) listener()
}

function getOrCreate(project: string): Entry {
  let entry = entries.get(project)
  if (!entry) {
    entry = {
      summary: null,
      listeners: new Set(),
      stopEvents: null,
      timer: null,
      teardownTimer: null,
      generation: 0,
      inFlight: false,
    }
    entries.set(project, entry)
  }
  return entry
}

async function fetchSummary(project: string, entry: Entry) {
  const mine = ++entry.generation
  entry.inFlight = true
  try {
    const response = await fetch(summaryUrl(project))
    if (mine !== entry.generation) return
    if (response.status === 404) {
      // Unlinked / non-source project (e.g. raw PDF or scratch-only): quietly treat as 0 pending.
      entry.summary = { project, revision: null, pending_slots: 0, pending_options: 0, slots: [] }
      notify(entry)
      return
    }
    const body = await response.json().catch(() => null)
    if (mine !== entry.generation) return
    if (!response.ok) {
      throw Object.assign(new Error(body?.error || `Reading Edits summary returned HTTP ${response.status}`), { status: response.status })
    }
    if (body && typeof body === 'object' && Array.isArray(body.slots)) {
      entry.summary = body as PassageOptionsSummaryResponse
      notify(entry)
    }
  } catch (error) {
    if (mine !== entry.generation) return
    reportUiError({
      surface: 'edits',
      action: 'load-summary',
      error,
      context: { project },
      level: 'warn',
    })
  } finally {
    if (mine === entry.generation) entry.inFlight = false
  }
}

function scheduleFetch(project: string, entry: Entry, immediate = false) {
  if (entry.timer !== null) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
  if (immediate) {
    void fetchSummary(project, entry)
    return
  }
  entry.timer = setTimeout(() => {
    entry.timer = null
    if (entry.listeners.size > 0) void fetchSummary(project, entry)
  }, REFETCH_MS)
}

function startWatching(project: string, entry: Entry) {
  if (entry.teardownTimer !== null) {
    clearTimeout(entry.teardownTimer)
    entry.teardownTimer = null
  }
  if (entry.stopEvents) return
  void fetchSummary(project, entry)
  entry.stopEvents = listenToProjectEvents({
    onOpen: () => scheduleFetch(project, entry),
    onEvent: event => {
      if (event.name !== project) return
      if (
        event.type === 'passage-options-changed'
        || event.type === 'sync-changed'
        || event.type === 'version-committed'
        || event.type === 'doc-arrived'
      ) {
        scheduleFetch(project, entry)
      }
    },
  })
}

function stopWatching(project: string, entry: Entry) {
  if (entry.teardownTimer !== null) {
    clearTimeout(entry.teardownTimer)
    entry.teardownTimer = null
  }
  if (entry.timer !== null) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
  entry.stopEvents?.()
  entry.stopEvents = null
  entry.generation++
  if (entry.listeners.size === 0) entries.delete(project)
}

export function subscribeEditsSummary(project: string, listener: () => void): () => void {
  const entry = getOrCreate(project)
  entry.listeners.add(listener)
  startWatching(project, entry)
  return () => {
    entry.listeners.delete(listener)
    if (entry.listeners.size === 0 && entry.teardownTimer === null) {
      entry.teardownTimer = setTimeout(() => {
        entry.teardownTimer = null
        if (entry.listeners.size === 0) stopWatching(project, entry)
      }, IDLE_TEARDOWN_MS)
    }
  }
}

export function getEditsSummarySnapshot(project: string | null | undefined): PassageOptionsSummaryResponse | null {
  if (!project) return null
  return entries.get(project)?.summary ?? null
}

/** Push fresh slot status from `EditsColumnHost` immediately into all subscribers (pill + chat cards). */
export function publishEditsSummaryFromSlots(project: string, revision: string | null, slots: readonly PassageSlot[]) {
  const entry = getOrCreate(project)
  entry.generation++
  entry.summary = buildSummaryFromSlots(project, revision, slots)
  notify(entry)
}

/** Request an immediate summary refresh (e.g. after applying or reverting an option). */
export function refreshEditsSummary(project: string) {
  const entry = entries.get(project)
  if (!entry || entry.listeners.size === 0) return
  scheduleFetch(project, entry, true)
}

/** Inject a synthetic summary directly in unit tests; pass `null` to clear. */
export function setEditsSummaryForTests(project: string, summary: PassageOptionsSummaryResponse | null) {
  if (summary === null) {
    const existing = entries.get(project)
    if (existing) {
      existing.summary = null
      notify(existing)
    }
    return
  }
  const entry = getOrCreate(project)
  entry.summary = summary
  notify(entry)
}

const NOOP_UNSUBSCRIBE = () => {}
const SERVER_SNAPSHOT = () => null

/** React hook returning the live Edits summary for `projectName` (or `null` while loading/disabled). */
export function useEditsSummary(projectName: string | null | undefined): PassageOptionsSummaryResponse | null {
  const key = typeof projectName === 'string' ? projectName.trim() : ''
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeEditsSummary(key, listener) : NOOP_UNSUBSCRIBE),
    [key],
  )
  const getSnapshot = useCallback(
    () => getEditsSummarySnapshot(key || null),
    [key],
  )

  useEffect(() => {
    if (!key) return
    const entry = entries.get(key)
    if (entry && entry.listeners.size > 0 && !entry.summary && !entry.inFlight) {
      void fetchSummary(key, entry)
    }
  }, [key])

  return useSyncExternalStore(subscribe, getSnapshot, SERVER_SNAPSHOT)
}
