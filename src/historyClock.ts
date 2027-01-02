// The clock of a history copy: a tlda server running on a frozen copy of some
// past rows. `historyClock` in server.yaml lists the stretches of that record
// to play and how fast; the server puts it in the page's injected config. On
// every other server the list is absent, there is no clock, and `historyNow()`
// is the real time.
//
// The clock has one state, the playing position. The record's time at that
// position comes from the stretches: inside one, record time runs `speed` times
// as fast as playing time; between two, it jumps.

import { historicalPagePath } from '../shared/historical-tex.mjs'

export type HistoryStretch = { from: string; to: string; speed?: number }
/** The paper on screen from a time on: its project, and which saved version. */
export type HistoryPaper = { from: string; project: string; version?: string }
type Stretch = { from: number; to: number; speed: number; start: number; end: number }

export function timeline(list: readonly HistoryStretch[]): Stretch[] {
  let start = 0
  return list.map(item => {
    const from = Date.parse(item.from)
    const to = Date.parse(item.to)
    const speed = item.speed ?? 1
    const stretch = { from, to, speed, start, end: start + (to - from) / speed }
    start = stretch.end
    return stretch
  })
}

/** Record time at a playing position. A boundary belongs to the later stretch. */
export function recordTimeAt(stretches: readonly Stretch[], position: number): number {
  for (const s of stretches) {
    if (position < s.end) return s.from + Math.max(0, position - s.start) * s.speed
  }
  return stretches[stretches.length - 1].to
}

/** Playing position of a record time. A time in a gap is where the next stretch starts. */
export function positionOf(stretches: readonly Stretch[], time: number): number {
  for (const s of stretches) {
    if (time <= s.to) return s.start + Math.max(0, time - s.from) / s.speed
  }
  return stretches[stretches.length - 1].end
}

/**
 * Whether the clock has not reached a row yet. Anything after the record's end
 * was written by whoever is using the copy, so it is never held back.
 */
export function isHeldBack(timestamp: unknown, now: number, recordEnd: number): boolean {
  const at = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
  return at > now && at <= recordEnd
}

export const historyConfig = typeof window === 'undefined' ? undefined
  : (window as { __TLDA_CONFIG__?: { historyClock?: { stretches: HistoryStretch[]; tour?: unknown[]; viewer?: string; corrections?: Record<string, string>; papers?: HistoryPaper[]; linked?: Record<string, string> } } }).__TLDA_CONFIG__?.historyClock
const stretches = historyConfig ? timeline(historyConfig.stretches) : null
const total = stretches ? stretches[stretches.length - 1].end : 0
const recordEnd = stretches ? stretches[stretches.length - 1].to : 0

const TICK_MS = 100
let position = 0
let playing = false
let timer: ReturnType<typeof setInterval> | null = null
let lastTick = 0
const listeners = new Set<() => void>()

type HistoryClock = { position: number; total: number; time: number; playing: boolean }
let snapshot: HistoryClock | null = stretches
  ? { position, total, time: recordTimeAt(stretches, 0), playing }
  : null

function publish(): void {
  if (!stretches) return
  snapshot = { position, total, time: recordTimeAt(stretches, position), playing }
  for (const listener of [...listeners]) listener()
}

export const hasHistoryClock = stretches !== null

/** The paper that was open at a time. Before the first one listed, that one. */
export function paperAt(papers: readonly HistoryPaper[], time: number): HistoryPaper | null {
  let current = papers[0] ?? null
  for (const paper of papers) if (Date.parse(paper.from) <= time) current = paper
  return current
}

/** The paper the clock is at, or null where the copy lists none. */
export function getHistoryPaper(): HistoryPaper | null {
  return snapshot ? paperAt(historyConfig?.papers ?? [], snapshot.time) : null
}

/** A project's own file as the clock's version of it had it (`at-<version>/` in its output). */
export function atHistoryVersion(url: string): string {
  const paper = getHistoryPaper()
  const base = paper?.version && `/docs/${encodeURIComponent(paper.project)}/`
  const at = base ? url.indexOf(base) : -1
  return base && at >= 0 ? `${url.slice(0, at + base.length)}at-${paper.version}/${url.slice(at + base.length)}` : url
}

/** Whether the page opened on a paper that plays. Any other is one a link went to, in a tab of its own. */
export function opensReplay(papers: readonly HistoryPaper[], search: string): boolean {
  const project = new URLSearchParams(search).get('project')
  return !project || !papers.length || papers.some(paper => paper.project === project)
}

let drawn = ''
/** Said by the page once a saved version is on the canvas: its clock gets there first. */
export function historyVersionDrawn(version: string | undefined): void {
  drawn = version ?? ''
  publish()
}
export function getDrawnHistoryVersion(): string { return drawn }

const calendarDay = new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric', timeZone: 'UTC' })

/** What a preview of a paper says it is. In a history copy that is the day the copy has the paper as of, whatever the clock says. */
export function previewDating(project: string): string {
  if (!historyConfig) return 'Live'
  const day = historyConfig.linked?.[project]
  return day ? calendarDay.format(Date.parse(day)) : ''
}

/** Whether a history copy brought this version's pages along. */
export function isCopiedVersion(project: string, version: string): boolean {
  return !!historyConfig?.papers?.some(paper => paper.project === project && paper.version === version)
}

/** A page file as a saved version of a project had it. A history copy has its versions beside the output; a tlda renders them from history. */
export function savedVersionUrl(project: string, version: string, file: string): string {
  return isCopiedVersion(project, version) ? `/docs/${encodeURIComponent(project)}/at-${version}/${file}`
    : historicalPagePath(encodeURIComponent(project), version, file)
}

export function getHistoryClock(): HistoryClock | null { return snapshot }

export function positionOfTime(time: number): number { return stretches ? positionOf(stretches, time) : 0 }

export function historyNow(): number { return snapshot ? snapshot.time : Date.now() }

export function subscribeHistoryClock(listener: () => void): () => void {
  if (!stretches) return () => {}
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function seekHistoryClock(next: number): void {
  position = Math.min(total, Math.max(0, next))
  if (position >= total) stopTimer()
  publish()
}

function stopTimer(): void {
  if (timer) clearInterval(timer)
  timer = null
  playing = false
}

export function setHistoryClockPlaying(next: boolean): void {
  if (!stretches || next === playing) return
  if (!next) {
    stopTimer()
  } else {
    if (position >= total) position = 0
    playing = true
    lastTick = performance.now()
    timer = setInterval(() => {
      const now = performance.now()
      const elapsed = now - lastTick
      lastTick = now
      seekHistoryClock(position + elapsed)
    }, TICK_MS)
  }
  publish()
}

type RecordedRow = { type?: unknown; from?: unknown; to?: unknown; recipients?: unknown; timestamp?: unknown; _isText?: unknown; _activity?: unknown }

/**
 * Who was working at a time, and since when. The record has no status rows, so
 * it is read off what each agent did. Work on a message starts when it arrives
 * and lasts until the agent's last words before the next one.
 */
export function recordedWork(rows: readonly object[], now: number): Map<string, number> {
  const agents = new Map<string, { since: number; closed: boolean; next: boolean }>()
  const decided = new Set<string>()
  for (const row of rows as readonly RecordedRow[]) {
    const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
    if (Number.isNaN(at)) continue
    if (row._activity && typeof row.from === 'string') {
      const state = agents.get(row.from)
      if (!state || decided.has(row.from)) continue
      if (at > now) { state.next = true; decided.add(row.from) }
      else state.closed = !!row._isText
      continue
    }
    if (row.type !== 'chat') continue
    if (at > now && typeof row.from === 'string' && agents.has(row.from) && !decided.has(row.from)) {
      agents.get(row.from)!.next = true
      decided.add(row.from)
    }
    const to = Array.isArray(row.recipients) ? row.recipients : [row.to]
    for (const id of to) {
      if (typeof id !== 'string' || id === row.from || decided.has(id)) continue
      if (at > now) { if (agents.get(id)?.closed) decided.add(id); continue }
      agents.set(id, { since: at, closed: false, next: false })
    }
  }
  return new Map([...agents].filter(([, state]) => state.next).map(([id, state]) => [id, state.since]))
}

// Corrected wording for dictated messages, by event id. The rows keep what was
// recorded; a viewer reads one wording or the other.
const corrections = historyConfig?.corrections ?? {}
export const hasCorrections = Object.keys(corrections).length > 0
const WORDING_KEY = 'tlda:history-wording'
let corrected = hasCorrections
try { if (localStorage.getItem(WORDING_KEY) === 'recorded') corrected = false } catch { /* the default */ }

export function getShowsCorrections(): boolean { return corrected }

export function setShowsCorrections(next: boolean): void {
  try { localStorage.setItem(WORDING_KEY, next ? 'corrected' : 'recorded') } catch { /* this visit only */ }
  corrected = next
  publish()
}

const correctedRows = new WeakMap<object, object>()

/** The row with other text, and everything else the row's own; the same object each time. */
export function withText<T extends object>(row: T, text: string): T {
  let copy = correctedRows.get(row) as T | undefined
  if (!copy) {
    copy = Object.create(Object.getPrototypeOf(row), {
      ...Object.getOwnPropertyDescriptors(row),
      text: { value: text, enumerable: true, configurable: true, writable: true },
    }) as T
    correctedRows.set(row, copy)
  }
  return copy
}

function inChosenWording<T extends object>(row: T): T {
  if (!corrected) return row
  const { _dbId, id } = row as { _dbId?: unknown; id?: unknown }
  const text = corrections[String(_dbId ?? id)]
  return text === undefined ? row : withText(row, text)
}

/** The rows the clock has reached; the same array when there is no clock. */
export function throughHistoryClock<T extends object>(rows: readonly T[]): readonly T[] {
  if (!snapshot) return rows
  const now = snapshot.time
  return rows.filter(row => !isHeldBack((row as { timestamp?: unknown }).timestamp, now, recordEnd)).map(inChosenWording)
}
