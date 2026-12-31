/**
 * Incremental persistent recovery snapshot + write-outcome safety policy.
 *
 * Mobile browsers frequently evict backgrounded tabs while a user switches to
 * Tailscale and returns. Storing the active document/route, reading position,
 * editor drafts, and pending write outcome state incrementally in localStorage
 * ensures zero silent data loss and prevents blindly replaying non-idempotent
 * writes whose server outcome is unknown.
 */

export const RECOVERY_SNAPSHOT_STORAGE_KEY = 'tlda:recovery-snapshot:v1'
const MAX_SNAPSHOT_AGE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_SOURCE_DRAFTS = 20
const MAX_UNCERTAIN_WRITES = 40

/**
 * Operations verified to carry server-side idempotency (`operation_id` dedup or
 * idempotent set/replace semantics). Every other operation MUST NOT be blindly
 * replayed once transmitted over the wire with an unknown server outcome.
 */
export const IDEMPOTENT_FLEET_OPERATIONS = new Set<string>([
  'chat',
  'prefs-set',
  'login',
  'register',
  'notify',
  'label',
  'report-close',
  'spawn',
])

export type WriteDeliveryState =
  | 'queued-locally'
  | 'in-flight-unknown'
  | 'confirmed'
  | 'rejected'

export interface TrackedWriteRecord {
  id: string
  operation: string
  idempotent: boolean
  deliveryState: WriteDeliveryState
  createdAt: number
  transmittedAt: number | null
  summary?: string | null
}

export interface RouteSnapshot {
  pathname: string
  search: string
  hash: string
  project: string | null
  roomId: string | null
  updatedAt: number
}

export interface ReadingPositionSnapshot {
  roomId: string
  camera: { x: number; y: number; z: number } | null
  pageId: string | null
  tool: string | null
  scrollY: number | null
  updatedAt: number
}

export interface SourceEditorDraftSnapshot {
  project: string
  file: string
  text: string
  savedText: string
  /** The edits the server had not received, as a Yjs update in base64. */
  undelivered?: string | null
  baseRevision: string | null
  selectionAnchor: number | null
  updatedAt: number
}

export interface RecoverySnapshotData {
  version: 1
  route: RouteSnapshot | null
  positions: Record<string, ReadingPositionSnapshot>
  sourceDrafts: Record<string, SourceEditorDraftSnapshot>
  uncertainWrites: TrackedWriteRecord[]
  updatedAt: number
}

export interface SimpleStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export function isOperationIdempotentForReplay(operation: string): boolean {
  return IDEMPOTENT_FLEET_OPERATIONS.has(operation)
}

/**
 * Decide whether a pending write is safe to replay automatically on reconnect.
 *
 * - Never replay a write that already reached a terminal state.
 * - A write that never left the browser (`queued-locally`) is safe to send.
 * - A write that was already transmitted before disconnect (`in-flight-unknown`)
 *   has an unknown server outcome: replay ONLY when explicitly idempotent.
 */
export function shouldAutoReplayWrite(record: Pick<TrackedWriteRecord, 'deliveryState' | 'idempotent'>): boolean {
  if (record.deliveryState === 'confirmed' || record.deliveryState === 'rejected') return false
  if (record.deliveryState === 'queued-locally') return true
  return record.deliveryState === 'in-flight-unknown' && record.idempotent === true
}

export function sourceDraftKey(project: string, file: string): string {
  return `${project}::${file}`
}

function emptySnapshot(now: number): RecoverySnapshotData {
  return {
    version: 1,
    route: null,
    positions: {},
    sourceDrafts: {},
    uncertainWrites: [],
    updatedAt: now,
  }
}

export function createRecoverySnapshotStore(
  storage: SimpleStorageLike | null,
  nowFn: () => number = () => Date.now(),
) {
  let state: RecoverySnapshotData | null = null

  function read(): RecoverySnapshotData {
    if (state) return state
    const now = nowFn()
    if (!storage) {
      state = emptySnapshot(now)
      return state
    }
    try {
      const raw = storage.getItem(RECOVERY_SNAPSHOT_STORAGE_KEY)
      if (!raw) {
        state = emptySnapshot(now)
        return state
      }
      const parsed = JSON.parse(raw) as Partial<RecoverySnapshotData>
      if (parsed?.version !== 1) {
        state = emptySnapshot(now)
        return state
      }
      const cutoff = now - MAX_SNAPSHOT_AGE_MS
      const positions: Record<string, ReadingPositionSnapshot> = {}
      if (parsed.positions && typeof parsed.positions === 'object') {
        for (const [k, v] of Object.entries(parsed.positions)) {
          if (v && typeof v === 'object' && typeof v.updatedAt === 'number' && v.updatedAt > cutoff) {
            positions[k] = v
          }
        }
      }
      const sourceDrafts: Record<string, SourceEditorDraftSnapshot> = {}
      if (parsed.sourceDrafts && typeof parsed.sourceDrafts === 'object') {
        for (const [k, v] of Object.entries(parsed.sourceDrafts)) {
          if (v && typeof v === 'object' && typeof v.text === 'string' && typeof v.updatedAt === 'number' && v.updatedAt > cutoff) {
            sourceDrafts[k] = v
          }
        }
      }
      const uncertainWrites = Array.isArray(parsed.uncertainWrites)
        ? parsed.uncertainWrites.filter(
            (w): w is TrackedWriteRecord =>
              !!w && typeof w === 'object' && typeof w.id === 'string' && typeof w.createdAt === 'number' && w.createdAt > cutoff,
          )
        : []
      const route = parsed.route && typeof parsed.route === 'object' && parsed.route.updatedAt > cutoff
        ? parsed.route
        : null
      state = {
        version: 1,
        route,
        positions,
        sourceDrafts,
        uncertainWrites,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : now,
      }
      return state
    } catch {
      state = emptySnapshot(now)
      return state
    }
  }

  function persist() {
    const current = read()
    current.updatedAt = nowFn()
    // Bound entries
    const draftEntries = Object.entries(current.sourceDrafts)
    if (draftEntries.length > MAX_SOURCE_DRAFTS) {
      draftEntries.sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [key] of draftEntries.slice(0, draftEntries.length - MAX_SOURCE_DRAFTS)) {
        delete current.sourceDrafts[key]
      }
    }
    if (current.uncertainWrites.length > MAX_UNCERTAIN_WRITES) {
      current.uncertainWrites = current.uncertainWrites.slice(-MAX_UNCERTAIN_WRITES)
    }
    if (!storage) return
    try {
      storage.setItem(RECOVERY_SNAPSHOT_STORAGE_KEY, JSON.stringify(current))
    } catch {
      /* Quota or private browsing: keep in-memory snapshot intact. */
    }
  }

  return {
    getSnapshot(): RecoverySnapshotData {
      return read()
    },

    saveRoute(route: Omit<RouteSnapshot, 'updatedAt'>): void {
      const current = read()
      current.route = { ...route, updatedAt: nowFn() }
      persist()
    },

    getRoute(): RouteSnapshot | null {
      return read().route
    },

    saveReadingPosition(position: Omit<ReadingPositionSnapshot, 'updatedAt'>): void {
      const current = read()
      current.positions[position.roomId] = { ...position, updatedAt: nowFn() }
      persist()
    },

    getReadingPosition(roomId: string): ReadingPositionSnapshot | null {
      return read().positions[roomId] ?? null
    },

    saveSourceEditorDraft(draft: Omit<SourceEditorDraftSnapshot, 'updatedAt'>): void {
      const current = read()
      const key = sourceDraftKey(draft.project, draft.file)
      if (!draft.text || draft.text === draft.savedText) {
        if (key in current.sourceDrafts) {
          delete current.sourceDrafts[key]
          persist()
        }
        return
      }
      current.sourceDrafts[key] = { ...draft, updatedAt: nowFn() }
      persist()
    },

    getSourceEditorDraft(project: string, file: string): SourceEditorDraftSnapshot | null {
      return read().sourceDrafts[sourceDraftKey(project, file)] ?? null
    },

    clearSourceEditorDraft(project: string, file: string): void {
      const current = read()
      const key = sourceDraftKey(project, file)
      if (key in current.sourceDrafts) {
        delete current.sourceDrafts[key]
        persist()
      }
    },

    recordUncertainWrite(record: Omit<TrackedWriteRecord, 'deliveryState' | 'createdAt'> & { createdAt?: number }): void {
      const current = read()
      if (current.uncertainWrites.some(existing => existing.id === record.id)) return
      current.uncertainWrites.push({
        ...record,
        deliveryState: 'in-flight-unknown',
        createdAt: record.createdAt ?? nowFn(),
      })
      persist()
    },

    getUncertainWrites(): TrackedWriteRecord[] {
      return [...read().uncertainWrites]
    },

    dismissUncertainWrite(id: string): void {
      const current = read()
      const next = current.uncertainWrites.filter(w => w.id !== id)
      if (next.length !== current.uncertainWrites.length) {
        current.uncertainWrites = next
        persist()
      }
    },

    resetCacheForTest(): void {
      state = null
    },
  }
}

function browserStorage(): SimpleStorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export const recoverySnapshotStore = createRecoverySnapshotStore(browserStorage())
