import { useEffect, useState } from 'react'
import { DATABASE_HTTP } from '../activeConfig'
// @ts-ignore — shared vanilla module used by server + frontend; lives in shared/ so the live image ships it.
import { spawnModelsFromCapabilitiesResponse } from '../../shared/spawn-model-options.mjs'
import { spawnModelCatalogContextKey, type SpawnModelLoadStatus } from './spawn-model-catalog-memory'

export type SpawnModelOptionSpec = {
  default: string
  values: Record<string, { options?: Record<string, SpawnModelOptionSpec> }>
}

export type SeatUsage = {
  status: 'ok' | 'exhausted' | 'unknown'
  windows?: Array<{ name: string; usedPercent: number; resetsAtMs: number | null }>
  reason?: string
  stale?: boolean
  observedAt?: number
}

// `owners`: the people the account belongs to, by name; empty for the operator's own.
export type ClaudeAccountChoice = { name: string; ok: boolean; usage: SeatUsage | null; reason: string | null; owners?: string[] }

export type AvailableSpawnModels = {
  aliases: string[]
  // Claude accounts (seats) a launch from the project's lane can bill to.
  claudeAccounts: ClaudeAccountChoice[]
  defaultClaudeAccount: string | null
  // On the machine "cloud": the Google accounts a Gemini agent can run on.
  geminiAccounts: Array<{ name: string; ok: boolean; reason: string | null }>
  defaultGeminiAccount: string | null
  models: Array<{
    alias: string
    id?: string
    kind: string | null
    group?: string | null
    level?: number | null
    description?: string
    aliasOf?: string | null
    aliasedBy?: string | null
    pinned?: boolean
    options: Record<string, SpawnModelOptionSpec>
    usage?: SeatUsage | null
    // The Claude account a mint of this model gets when it names none.
    account?: string
    // Every account is out: a mint naming none starts on `account` and waits.
    waits?: string
  }>
  defaultAlias: string
  machine: string | null
  // The resolved daemon's full key, e.g. "air:testing".
  daemonKey: string | null
  route: string | null
  loading: boolean
  // Which request the load state belongs to, so a reader can tell a settled
  // reply for this context from the previous context's list kept for Mint.
  loadStatus: SpawnModelLoadStatus
  loadContextKey: string | null
  error: string | null
}

export const EMPTY_SPAWN_MODELS: AvailableSpawnModels = {
  aliases: [],
  claudeAccounts: [],
  defaultClaudeAccount: null,
  geminiAccounts: [],
  defaultGeminiAccount: null,
  models: [],
  defaultAlias: '',
  machine: null,
  daemonKey: null,
  route: null,
  loading: false,
  loadStatus: 'idle',
  loadContextKey: null,
  error: null,
}

export async function loadAvailableSpawnModels(
  userId: string,
  contextOrFetch: { project?: string | null; machine?: string | null } | typeof fetch = {},
  fetchFn: typeof fetch = fetch,
): Promise<Omit<AvailableSpawnModels, 'loading' | 'loadStatus' | 'loadContextKey'>> {
  const context = typeof contextOrFetch === 'function' ? {} : contextOrFetch
  const fetcher = typeof contextOrFetch === 'function' ? contextOrFetch : fetchFn
  const params = new URLSearchParams({
    target: 'fresh-spawn-current',
    user: userId,
    // Each seat's remaining allowance and reset, shown beside its models.
    usage: '1',
  })
  if (context.project) params.set('project', context.project)
  if (context.machine) params.set('machine', context.machine)
  const r = await fetcher(`${DATABASE_HTTP}/api/fleet/spawn-availability?${params.toString()}`)
  if (!r.ok) throw new Error(String(r.status))
  const next = spawnModelsFromCapabilitiesResponse(await r.json())
  return {
    aliases: next.aliases,
    claudeAccounts: next.claudeAccounts || [],
    defaultClaudeAccount: next.defaultClaudeAccount || null,
    geminiAccounts: next.geminiAccounts || [],
    defaultGeminiAccount: next.defaultGeminiAccount || null,
    models: next.models,
    defaultAlias: next.defaultAlias,
    machine: next.machine,
    daemonKey: next.daemonKey,
    route: next.route,
    error: next.error,
  }
}

export function useAvailableSpawnModels(
  userId: string | null | undefined,
  context: { project?: string | null; machine?: string | null } = {},
): AvailableSpawnModels {
  const [models, setModels] = useState<AvailableSpawnModels>(EMPTY_SPAWN_MODELS)
  const project = context.project || ''
  const machine = context.machine || ''

  useEffect(() => {
    if (!userId) {
      setModels(EMPTY_SPAWN_MODELS)
      return
    }

    let cancelled = false
    const loadContextKey = spawnModelCatalogContextKey({ user: userId, project: project || null, machine: machine || null })
    // Mint keeps the list it has while the next context loads; loadStatus and
    // loadContextKey are how label readers tell that kept list is not this
    // context's settled reply.
    setModels(prev => ({ ...prev, loading: true, loadStatus: 'loading', loadContextKey, error: null }))
    loadAvailableSpawnModels(userId, { project: project || null, machine: machine || null })
      .then(next => {
        if (cancelled) return
        setModels({
          aliases: next.aliases,
          claudeAccounts: next.claudeAccounts,
          defaultClaudeAccount: next.defaultClaudeAccount,
          geminiAccounts: next.geminiAccounts,
          defaultGeminiAccount: next.defaultGeminiAccount,
          models: next.models,
          defaultAlias: next.defaultAlias,
          machine: next.machine,
          daemonKey: next.daemonKey,
          route: next.route,
          loading: false,
          loadStatus: next.error ? 'failed' : 'loaded',
          loadContextKey,
          error: next.error,
        })
      })
      .catch(e => {
        if (cancelled) return
        setModels({
          ...EMPTY_SPAWN_MODELS,
          loadStatus: 'failed',
          loadContextKey,
          error: e?.message || String(e),
        })
      })
    return () => { cancelled = true }
  }, [userId, project, machine])

  return models
}
