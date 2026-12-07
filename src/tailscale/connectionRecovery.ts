import { resolveTailnetBackend, type TailnetBackendConfig } from './platform'

export type BackendReachabilityStatus =
  | 'unknown'
  | 'connected'
  | 'unreachable'
  | 'auth-required'
  | 'server-error'

export const SW_BYPASS_QUERY_PARAM = '_tlda_sw_bypass'
export const DEFAULT_PROBE_TIMEOUT_MS = 4_500
export const DEFAULT_BACKOFF_SCHEDULE_MS: readonly number[] = [2_000, 4_000, 8_000, 15_000, 30_000]
export const DEFAULT_WAKEUP_COALESCE_MS = 250

export interface HealthProbeOutcome {
  status: Exclude<BackendReachabilityStatus, 'unknown'>
  httpStatus: number | null
  reason: string
  detail: string | null
  probedAt: number
}

export interface ConnectionRecoverySnapshot {
  enabled: boolean
  backendOrigin: string | null
  tailnetHost: string | null
  status: BackendReachabilityStatus
  checking: boolean
  httpStatus: number | null
  reason: string | null
  detail: string | null
  attemptCount: number
  nextRetryAt: number | null
  lastCheckedAt: number | null
  lastConnectedAt: number | null
  disconnectedSince: number | null
  recoveryCount: number
}

export interface FetchFailureReport {
  httpStatus?: number | null
  error?: unknown
  source?: string
}

export interface ConnectionRecoveryTimerApi {
  setTimeout: typeof setTimeout
  clearTimeout: typeof clearTimeout
  now: () => number
}

export interface ConnectionRecoveryOptions {
  config: TailnetBackendConfig
  fetcher?: typeof fetch
  timeoutMs?: number
  backoffScheduleMs?: readonly number[]
  wakeupCoalesceMs?: number
  timers?: ConnectionRecoveryTimerApi
  isVisible?: () => boolean
}

export interface ConnectionRecoveryController {
  getSnapshot(): ConnectionRecoverySnapshot
  subscribe(listener: () => void): () => void
  onRecovered(listener: () => void): () => void
  probeNow(reason?: string): Promise<HealthProbeOutcome | null>
  retryNow(): Promise<HealthProbeOutcome | null>
  reportTransportConnected(source?: string): void
  reportTransportDisconnected(source?: string): void
  reportFetchFailure(report: FetchFailureReport): void
  handleVisibilityChange(visibilityState: DocumentVisibilityState | string): void
  handlePageShow(persisted?: boolean): void
  handlePageHide(): void
  handleOnline(): void
  attachWindowListeners(win?: Window, doc?: Document): () => void
  dispose(): void
}

export function buildHealthProbeUrl(backendOrigin: string): string {
  const url = new URL('/api/health', backendOrigin)
  url.searchParams.set(SW_BYPASS_QUERY_PARAM, '1')
  return url.toString()
}

export function classifyHealthProbeResponse(
  httpStatus: number,
  now = Date.now(),
): HealthProbeOutcome {
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      status: 'auth-required',
      httpStatus,
      reason: 'auth-required',
      detail: `HTTP ${httpStatus}`,
      probedAt: now,
    }
  }
  if (httpStatus >= 500 && httpStatus < 600) {
    return {
      status: 'server-error',
      httpStatus,
      reason: 'server-error',
      detail: `HTTP ${httpStatus}`,
      probedAt: now,
    }
  }
  if (httpStatus >= 200 && httpStatus < 300) {
    return {
      status: 'connected',
      httpStatus,
      reason: 'ok',
      detail: null,
      probedAt: now,
    }
  }
  // Other 4xx responses still prove the backend was reached over the network.
  return {
    status: 'server-error',
    httpStatus,
    reason: 'unexpected-http-status',
    detail: `HTTP ${httpStatus}`,
    probedAt: now,
  }
}

export function classifyHealthProbeError(
  error: unknown,
  now = Date.now(),
): HealthProbeOutcome {
  const err = error as { name?: string; message?: string } | null | undefined
  const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError'
  const detail = typeof err?.message === 'string' && err.message.trim()
    ? err.message.trim()
    : isTimeout
      ? 'Health check timed out'
      : 'Network request failed'
  return {
    status: 'unreachable',
    httpStatus: null,
    reason: isTimeout ? 'timeout' : 'network-error',
    detail,
    probedAt: now,
  }
}

export async function probeBackendHealth(
  backendOrigin: string,
  options: {
    fetcher?: typeof fetch
    timeoutMs?: number
    signal?: AbortSignal
    timers?: ConnectionRecoveryTimerApi
  } = {},
): Promise<HealthProbeOutcome> {
  const fetcher = options.fetcher ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const timers: ConnectionRecoveryTimerApi = options.timers ?? {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    now: () => Date.now(),
  }

  const controller = new AbortController()
  let timedOut = false
  const onExternalAbort = () => controller.abort()
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort()
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  const timer = timers.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    const url = buildHealthProbeUrl(backendOrigin)
    const response = await fetcher(url, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    })
    return classifyHealthProbeResponse(response.status, timers.now())
  } catch (error) {
    if (timedOut) {
      const timeoutError = new Error(`Health check timed out after ${timeoutMs}ms`)
      timeoutError.name = 'TimeoutError'
      return classifyHealthProbeError(timeoutError, timers.now())
    }
    return classifyHealthProbeError(error, timers.now())
  } finally {
    timers.clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}

function isDisconnectedStatus(status: BackendReachabilityStatus): boolean {
  return status === 'unreachable' || status === 'auth-required' || status === 'server-error'
}

export function createConnectionRecoveryController(
  options: ConnectionRecoveryOptions,
): ConnectionRecoveryController {
  const resolved = resolveTailnetBackend(options.config)
  const backoffSchedule = options.backoffScheduleMs?.length
    ? options.backoffScheduleMs
    : DEFAULT_BACKOFF_SCHEDULE_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const wakeupCoalesceMs = options.wakeupCoalesceMs ?? DEFAULT_WAKEUP_COALESCE_MS
  const timers: ConnectionRecoveryTimerApi = options.timers ?? {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    now: () => Date.now(),
  }
  const isVisible = options.isVisible ?? (() => {
    if (typeof document === 'undefined') return true
    return document.visibilityState !== 'hidden'
  })

  let snapshot: ConnectionRecoverySnapshot = {
    enabled: resolved.enabled,
    backendOrigin: resolved.backendOrigin,
    tailnetHost: resolved.tailnetHost,
    status: 'unknown',
    checking: false,
    httpStatus: null,
    reason: null,
    detail: null,
    attemptCount: 0,
    nextRetryAt: null,
    lastCheckedAt: null,
    lastConnectedAt: null,
    disconnectedSince: null,
    recoveryCount: 0,
  }

  const listeners = new Set<() => void>()
  const recoveryListeners = new Set<() => void>()

  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let backoffIndex = 0
  let inFlight: Promise<HealthProbeOutcome | null> | null = null
  let inFlightAbort: AbortController | null = null
  let lastWakeupProbeStartedAt = 0
  let pendingCheckOnVisible = false
  let disposed = false

  function emit() {
    for (const listener of listeners) {
      try { listener() } catch { /* isolate subscriber errors */ }
    }
  }

  function emitRecovered() {
    for (const listener of recoveryListeners) {
      try { listener() } catch { /* isolate subscriber errors */ }
    }
  }

  function updateSnapshot(patch: Partial<ConnectionRecoverySnapshot>) {
    let changed = false
    for (const key of Object.keys(patch) as (keyof ConnectionRecoverySnapshot)[]) {
      if (snapshot[key] !== patch[key]) {
        changed = true
        break
      }
    }
    if (!changed) return
    snapshot = { ...snapshot, ...patch }
    emit()
  }

  function clearRetryTimer() {
    if (retryTimer !== null) {
      timers.clearTimeout(retryTimer)
      retryTimer = null
    }
    if (snapshot.nextRetryAt !== null) {
      updateSnapshot({ nextRetryAt: null })
    }
  }

  function abortInFlight() {
    if (inFlightAbort) {
      inFlightAbort.abort()
      inFlightAbort = null
    }
    inFlight = null
    if (snapshot.checking) {
      updateSnapshot({ checking: false })
    }
  }

  function scheduleBackoffRetry() {
    clearRetryTimer()
    if (disposed || !snapshot.enabled) return
    // Never schedule timers while hidden, and do not poll automatically on auth-required.
    if (!isVisible()) {
      pendingCheckOnVisible = true
      return
    }
    if (snapshot.status !== 'unreachable' && snapshot.status !== 'server-error') return

    const delayMs = backoffSchedule[Math.min(backoffIndex, backoffSchedule.length - 1)]
    backoffIndex = Math.min(backoffIndex + 1, backoffSchedule.length - 1)
    const nextRetryAt = timers.now() + delayMs
    updateSnapshot({ nextRetryAt })
    retryTimer = timers.setTimeout(() => {
      retryTimer = null
      updateSnapshot({ nextRetryAt: null })
      if (disposed || !isVisible()) {
        pendingCheckOnVisible = true
        return
      }
      void probeNow('backoff')
    }, delayMs)
  }

  function applyOutcome(outcome: HealthProbeOutcome) {
    const wasDisconnected = isDisconnectedStatus(snapshot.status)
    const now = outcome.probedAt

    if (outcome.status === 'connected') {
      clearRetryTimer()
      backoffIndex = 0
      pendingCheckOnVisible = false
      updateSnapshot({
        status: 'connected',
        checking: false,
        httpStatus: outcome.httpStatus,
        reason: null,
        detail: null,
        nextRetryAt: null,
        lastCheckedAt: now,
        lastConnectedAt: now,
        disconnectedSince: null,
        recoveryCount: wasDisconnected ? snapshot.recoveryCount + 1 : snapshot.recoveryCount,
      })
      if (wasDisconnected) emitRecovered()
      return
    }

    updateSnapshot({
      status: outcome.status,
      checking: false,
      httpStatus: outcome.httpStatus,
      reason: outcome.reason,
      detail: outcome.detail,
      lastCheckedAt: now,
      disconnectedSince: snapshot.disconnectedSince ?? now,
    })

    if (outcome.status === 'unreachable' || outcome.status === 'server-error') {
      scheduleBackoffRetry()
    } else {
      clearRetryTimer()
    }
  }

  async function probeNow(reason = 'probe'): Promise<HealthProbeOutcome | null> {
    if (disposed || !snapshot.enabled || !snapshot.backendOrigin) return null
    if (!isVisible() && reason !== 'manual') {
      pendingCheckOnVisible = true
      return null
    }
    if (inFlight) return inFlight

    clearRetryTimer()
    const abortController = new AbortController()
    inFlightAbort = abortController
    const now = timers.now()
    if (reason === 'visibilitychange' || reason === 'pageshow' || reason === 'online') {
      lastWakeupProbeStartedAt = now
    }
    updateSnapshot({
      checking: true,
      attemptCount: snapshot.attemptCount + 1,
    })

    const run = probeBackendHealth(snapshot.backendOrigin, {
      fetcher: options.fetcher,
      timeoutMs,
      signal: abortController.signal,
      timers,
    }).then(outcome => {
      // Ignore results from a probe that was aborted because the page went hidden or disposed.
      if (disposed || inFlightAbort !== abortController || abortController.signal.aborted) {
        return null
      }
      inFlightAbort = null
      inFlight = null
      applyOutcome(outcome)
      return outcome
    })

    inFlight = run
    return run
  }

  async function retryNow(): Promise<HealthProbeOutcome | null> {
    if (disposed || !snapshot.enabled) return null
    backoffIndex = 0
    return probeNow('manual')
  }

  function reportTransportConnected(_source?: string) {
    if (disposed || !snapshot.enabled) return
    const wasDisconnected = isDisconnectedStatus(snapshot.status)
    clearRetryTimer()
    abortInFlight()
    backoffIndex = 0
    pendingCheckOnVisible = false
    const now = timers.now()
    updateSnapshot({
      status: 'connected',
      checking: false,
      httpStatus: 200,
      reason: null,
      detail: null,
      nextRetryAt: null,
      lastConnectedAt: now,
      disconnectedSince: null,
      recoveryCount: wasDisconnected ? snapshot.recoveryCount + 1 : snapshot.recoveryCount,
    })
    if (wasDisconnected) emitRecovered()
  }

  function reportTransportDisconnected(_source?: string) {
    if (disposed || !snapshot.enabled) return
    if (!isVisible()) {
      pendingCheckOnVisible = true
      return
    }
    // Verify reachability via /api/health rather than assuming a WS drop means VPN is off.
    if (!inFlight && retryTimer === null) {
      backoffIndex = 0
      void probeNow('transport-disconnected')
    }
  }

  function reportFetchFailure(report: FetchFailureReport) {
    if (disposed || !snapshot.enabled) return
    const now = timers.now()
    if (typeof report.httpStatus === 'number' && report.httpStatus > 0) {
      const outcome = classifyHealthProbeResponse(report.httpStatus, now)
      if (outcome.status !== 'connected') {
        abortInFlight()
        applyOutcome(outcome)
      }
      return
    }
    if (!isVisible()) {
      pendingCheckOnVisible = true
      return
    }
    if (!inFlight) {
      backoffIndex = 0
      void probeNow(report.source || 'fetch-failure')
    }
  }

  function triggerWakeupProbe(reason: 'visibilitychange' | 'pageshow' | 'online', forceIfPending = false) {
    if (disposed || !snapshot.enabled) return
    if (!isVisible()) return
    const shouldProbe = isDisconnectedStatus(snapshot.status) || pendingCheckOnVisible || forceIfPending
    if (!shouldProbe) return
    pendingCheckOnVisible = false
    const now = timers.now()
    if (inFlight) return
    if (lastWakeupProbeStartedAt > 0 && now - lastWakeupProbeStartedAt < wakeupCoalesceMs) {
      return
    }
    backoffIndex = 0
    void probeNow(reason)
  }

  function handleVisibilityChange(visibilityState: DocumentVisibilityState | string) {
    if (disposed || !snapshot.enabled) return
    if (visibilityState === 'hidden') {
      if (isDisconnectedStatus(snapshot.status) || inFlight || retryTimer !== null) {
        pendingCheckOnVisible = true
      }
      clearRetryTimer()
      abortInFlight()
      return
    }
    if (visibilityState === 'visible') {
      triggerWakeupProbe('visibilitychange')
    }
  }

  function handlePageShow(persisted = false) {
    if (disposed || !snapshot.enabled) return
    triggerWakeupProbe('pageshow', persisted && isDisconnectedStatus(snapshot.status))
  }

  function handlePageHide() {
    if (disposed || !snapshot.enabled) return
    if (isDisconnectedStatus(snapshot.status) || inFlight || retryTimer !== null) {
      pendingCheckOnVisible = true
    }
    clearRetryTimer()
    abortInFlight()
  }

  function handleOnline() {
    if (disposed || !snapshot.enabled) return
    triggerWakeupProbe('online')
  }

  function attachWindowListeners(
    win: Window | undefined = typeof window !== 'undefined' ? window : undefined,
    doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
  ): () => void {
    if (!win && !doc) return () => {}
    const onVisibility = () => {
      if (doc) handleVisibilityChange(doc.visibilityState)
    }
    const onPageShow = (event: PageTransitionEvent) => {
      handlePageShow(Boolean(event?.persisted))
    }
    const onPageHide = () => {
      handlePageHide()
    }
    const onOnline = () => {
      handleOnline()
    }
    doc?.addEventListener('visibilitychange', onVisibility)
    win?.addEventListener('pageshow', onPageShow)
    win?.addEventListener('pagehide', onPageHide)
    win?.addEventListener('online', onOnline)
    return () => {
      doc?.removeEventListener('visibilitychange', onVisibility)
      win?.removeEventListener('pageshow', onPageShow)
      win?.removeEventListener('pagehide', onPageHide)
      win?.removeEventListener('online', onOnline)
    }
  }

  function dispose() {
    disposed = true
    clearRetryTimer()
    abortInFlight()
    listeners.clear()
    recoveryListeners.clear()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    onRecovered(listener) {
      recoveryListeners.add(listener)
      return () => { recoveryListeners.delete(listener) }
    },
    probeNow,
    retryNow,
    reportTransportConnected,
    reportTransportDisconnected,
    reportFetchFailure,
    handleVisibilityChange,
    handlePageShow,
    handlePageHide,
    handleOnline,
    attachWindowListeners,
    dispose,
  }
}

// --- Shared active controller bridge (safe no-op when uninitialized, e.g. Node unit tests) ---

let activeController: ConnectionRecoveryController | null = null
let activeDetach: (() => void) | null = null

export function setActiveConnectionRecovery(
  controller: ConnectionRecoveryController | null,
  attachListeners = true,
): void {
  activeDetach?.()
  activeDetach = null
  activeController = controller
  if (controller && attachListeners && typeof window !== 'undefined') {
    activeDetach = controller.attachWindowListeners(window, typeof document !== 'undefined' ? document : undefined)
  }
}

export function getActiveConnectionRecovery(): ConnectionRecoveryController | null {
  return activeController
}

export function reportBackendTransportConnected(source?: string): void {
  activeController?.reportTransportConnected(source)
}

export function reportBackendTransportDisconnected(source?: string): void {
  activeController?.reportTransportDisconnected(source)
}

export function reportBackendFetchFailure(report: FetchFailureReport): void {
  activeController?.reportFetchFailure(report)
}

export function onBackendRecovered(listener: () => void): () => void {
  if (!activeController) return () => {}
  return activeController.onRecovered(listener)
}
