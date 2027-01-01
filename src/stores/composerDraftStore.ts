/**
 * Composer draft store — unsent chat text, per composer instance.
 *
 * The chat composer is an uncontrolled <textarea>, so its only copy of the text
 * was the DOM node's value. Anything that unmounts the composer destroyed it:
 * opening filter mode on a chat panel (which a filter pill merely hovering over
 * the panel does on its own), the viewport culling shell, switching threads in
 * the inbox. No text should ever vanish.
 *
 * Two buffers, deliberately different lifetimes:
 *
 * - The DRAFT is what a person has typed and not sent. Survives remount AND
 *   reload, so it is mirrored to localStorage.
 * - The CLEARED buffer backs the composer's ✕/↺ pair — state a person explicitly
 *   threw away and may want back. Memory only: a ↺ button offering to restore
 *   state from a session two days ago is a surprise, not a rescue.
 */

const STORAGE_KEY = 'tlda-chat-drafts'
const RELOAD_CURSOR_KEY = 'tlda:reload-chat-cursor'
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_ENTRIES = 50
const WRITE_DEBOUNCE_MS = 300

type StoredDraft = { text: string; ts: number }
export type ClearedComposerDraft = { text: string; voiceTarget?: unknown }

const drafts = new Map<string, StoredDraft>()
const cleared = new Map<string, ClearedComposerDraft>()
let hydrated = false
let writeTimer: ReturnType<typeof setTimeout> | null = null

/** Keys this tab has changed since it last wrote, so another tab's drafts are left alone. */
const changed = new Set<string>()

/** What is saved, by every tab. Null when it could not be read. */
function readSaved(): Map<string, StoredDraft> | null {
  try {
    const saved = new Map<string, StoredDraft>()
    const cutoff = Date.now() - MAX_AGE_MS
    for (const [key, entry] of Object.entries(JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Record<string, StoredDraft>)) {
      if (!entry || typeof entry.text !== 'string' || !entry.text) continue
      if (!(entry.ts > cutoff)) continue
      saved.set(key, entry)
    }
    return saved
  } catch (e) {
    // Nothing to recover, but say so: silent draft loss is the bug this file exists to fix.
    console.warn('[composer-draft] could not read saved drafts:', e)
    return null
  }
}

function hydrate() {
  if (hydrated) return
  hydrated = true
  for (const [key, entry] of readSaved() ?? []) drafts.set(key, entry)
}

/** Write this tab's changes over what is saved now, dropping stale and surplus entries. */
function persist() {
  writeTimer = null
  const saved = readSaved()
  if (saved) {
    for (const key of [...drafts.keys()]) if (!changed.has(key) && !saved.has(key)) drafts.delete(key)
    for (const [key, entry] of saved) if (!changed.has(key)) drafts.set(key, entry)
  }
  const cutoff = Date.now() - MAX_AGE_MS
  for (const [key, entry] of drafts) {
    if (!(entry.ts > cutoff)) drafts.delete(key)
  }
  if (drafts.size > MAX_ENTRIES) {
    const oldestFirst = [...drafts].sort((a, b) => a[1].ts - b[1].ts)
    for (const [key] of oldestFirst.slice(0, drafts.size - MAX_ENTRIES)) drafts.delete(key)
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(drafts)))
    changed.clear()
  } catch (e) {
    // Private mode or quota. The in-memory copy still survives remounts, which is
    // the case that actually bit him; only reload durability is lost. Say which.
    console.warn('[composer-draft] drafts will not survive a reload:', e)
  }
}

/**
 * A chat panel's draft belongs to whom it was written to. A panel can come back
 * pointed at somebody else: the front page opens on whoever wrote last, and the
 * same place in another project's layout can hold another agent. Words written
 * to one agent must not turn up in a box that sends to another.
 */
export function chatDraftKey(shapeId: string, targets: readonly string[]): string {
  return `chat:${shapeId}>${JSON.stringify([...targets].sort())}`
}

/** Whom the newest draft in this panel was written to, if it was written after `since`. */
export function chatDraftTargets(shapeId: string, since: number): string[] {
  hydrate()
  const prefix = `chat:${shapeId}>`
  const [newest] = [...drafts]
    .filter(([key, entry]) => key.startsWith(prefix) && entry.ts > since && entry.text.trim())
    .sort((a, b) => b[1].ts - a[1].ts)
  return newest ? JSON.parse(newest[0].slice(prefix.length)) : []
}

/** Text he had typed and not sent, or '' if none. */
export function getComposerDraft(key: string): string {
  hydrate()
  // Saved before drafts were kept by agent: it goes to whom this panel sends now.
  const panel = key.slice(0, Math.max(0, key.indexOf('>')))
  const unaddressed = panel && !key.endsWith('>[]') ? drafts.get(panel) : undefined
  if (unaddressed) {
    if (!drafts.has(key)) saveComposerDraft(key, unaddressed.text)
    saveComposerDraft(panel, '')
  }
  return drafts.get(key)?.text ?? ''
}

/**
 * Record the current text. Debounced: this runs per keystroke, and localStorage
 * writes are synchronous. `flushComposerDraft` is the exact, immediate version
 * for unmount, where there is no later keystroke to coalesce with.
 */
export function saveComposerDraft(key: string, text: string) {
  hydrate()
  changed.add(key)
  if (text) drafts.set(key, { text, ts: Date.now() })
  else drafts.delete(key)
  if (writeTimer) return
  writeTimer = setTimeout(persist, WRITE_DEBOUNCE_MS)
}

/** Record the current text and write through now. Use on unmount. */
export function flushComposerDraft(key: string, text: string) {
  hydrate()
  if (text) {
    drafts.set(key, { text, ts: Date.now() })
  } else {
    if (!drafts.has(key)) return
    drafts.delete(key)
  }
  changed.add(key)
  if (writeTimer) {
    clearTimeout(writeTimer)
    writeTimer = null
  }
  persist()
}

/** Save an outstanding voice edit only if its source still matches the draft. */
export function flushComposerDraftIfUnchanged(key: string, before: string, text: string): boolean {
  hydrate()
  const saved = changed.has(key) ? null : readSaved()
  const current = saved ? saved.get(key) : drafts.get(key)
  if ((current?.text ?? '') !== before) return false
  flushComposerDraft(key, text)
  return true
}

/** Flush any pending debounced draft writes synchronously (e.g. before mobile app switch / eviction). */
export function flushAllComposerDrafts() {
  // Only write when this tab actually has a pending debounced edit; an idle tab
  // going hidden must never overwrite drafts saved by another tab.
  if (!writeTimer) return
  clearTimeout(writeTimer)
  writeTimer = null
  persist()
}

/** Check what reached storage without replacing a newer draft from another composer. */
export function confirmComposerDraftsForReload() {
  hydrate()
  const toSave = [...changed].map(key => [key, drafts.get(key)?.text ?? ''] as const)
  if (writeTimer) flushAllComposerDrafts()
  else if (changed.size) persist()
  const saved = readSaved()
  if (!saved || changed.size) return false
  const agrees = (key: string, value: string) => (saved.get(key)?.text ?? '') === value
  return toSave.every(([key, value]) => agrees(key, value)) &&
    [...document.querySelectorAll<HTMLTextAreaElement>('textarea.tlda-composer-field')].every(field => {
      const key = field.dataset.composerDraftKey
      return field.value === '' || (!!key && agrees(key, field.value))
    })
}

export function rememberComposerCursorForReload(field: HTMLTextAreaElement | null) {
  try {
    const key = field?.dataset.composerDraftKey
    if (!field || !key) return true
    const cursor = JSON.stringify({ key, start: field.selectionStart, end: field.selectionEnd, at: Date.now() })
    sessionStorage.setItem(RELOAD_CURSOR_KEY, cursor)
    return sessionStorage.getItem(RELOAD_CURSOR_KEY) === cursor
  } catch {
    return false
  }
}

export function restoreComposerCursorAfterReload(field: HTMLTextAreaElement, key: string) {
  try {
    const raw = sessionStorage.getItem(RELOAD_CURSOR_KEY)
    if (!raw) return
    const cursor = JSON.parse(raw)
    if (!Number.isFinite(cursor?.at) || Date.now() - cursor.at > 30_000) {
      sessionStorage.removeItem(RELOAD_CURSOR_KEY)
      return
    }
    if (cursor.key !== key) return
    sessionStorage.removeItem(RELOAD_CURSOR_KEY)
    if (document.activeElement !== document.body && document.activeElement !== field) return
    if (!Number.isInteger(cursor.start) || !Number.isInteger(cursor.end)) return
    field.focus({ preventScroll: true })
    field.setSelectionRange(cursor.start, cursor.end)
  } catch { /* No restorable selection. */ }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushAllComposerDrafts()
  })
  window.addEventListener('pagehide', () => {
    flushAllComposerDrafts()
  })
}

/** The message went out — the draft is no longer unsent text. */
export function clearComposerDraft(key: string) {
  flushComposerDraft(key, '')
}

/** ✕ — stash what he threw away so ↺ can put it back. Memory only. */
export function stashClearedComposerDraft(key: string, entry: ClearedComposerDraft) {
  if (entry.text) cleared.set(key, entry)
  else cleared.delete(key)
}

/** Is there anything for ↺ to restore? */
export function peekClearedComposerDraft(key: string): ClearedComposerDraft | null {
  return cleared.get(key) ?? null
}

/** ↺ — hand back what ✕ took, and forget it. */
export function takeClearedComposerDraft(key: string): ClearedComposerDraft | null {
  const entry = cleared.get(key) ?? null
  cleared.delete(key)
  return entry
}

/** He typed again, so the cleared text is no longer what ↺ should offer. */
export function dropClearedComposerDraft(key: string) {
  cleared.delete(key)
}
