// The display fields of a spawn-model catalog, remembered in this browser so
// model labels at first paint say what the loaded list will say. A spawn-
// availability reply belongs to one context — it varies with the user, the
// project and the machine that answered — so a remembered list is kept per
// context and used only for that context while its own list loads. A
// successful reply, empty included, replaces its context's list; a failed or
// still-running fetch proves nothing and replaces nothing. Display fields
// only: nothing here can mint, and Mint keeps using the live reply.
export type RememberedSpawnModel = {
  alias: string
  id?: string
  description?: string
  group?: string | null
  kind?: string | null
  level?: number | null
  aliasOf?: string | null
  aliasedBy?: string | null
  pinned?: boolean
}

export type SpawnModelCatalogContext = {
  user?: string | null
  project?: string | null
  machine?: string | null
}

export type SpawnModelCatalogStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem?: (key: string) => void
}

export type SpawnModelLoadStatus = 'idle' | 'loading' | 'loaded' | 'failed'

export type SpawnModelLoad<Model> = {
  status: SpawnModelLoadStatus
  contextKey: string | null
  models: readonly Model[]
}

export const SPAWN_MODEL_CATALOG_STORAGE_KEY = 'tlda-spawn-model-catalogs'
const LEGACY_SPAWN_MODEL_CATALOG_KEY = 'tlda-spawn-model-catalog'

export function spawnModelCatalogContextKey(context: SpawnModelCatalogContext = {}): string {
  return JSON.stringify([context.user || '', context.project || '', context.machine || ''])
}

function cleanString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function cleanNullableString(value: unknown): string | null | undefined {
  if (value === null) return null
  return cleanString(value)
}

export function sanitizeSpawnModelCatalog(value: unknown): RememberedSpawnModel[] {
  if (!Array.isArray(value)) return []
  const clean: RememberedSpawnModel[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const fields = entry as Record<string, unknown>
    const alias = cleanString(fields.alias)
    if (!alias) continue
    const model: RememberedSpawnModel = { alias }
    const id = cleanString(fields.id)
    if (id) model.id = id
    const description = cleanString(fields.description)
    if (description) model.description = description
    const group = cleanNullableString(fields.group)
    if (group !== undefined) model.group = group
    const kind = cleanNullableString(fields.kind)
    if (kind !== undefined) model.kind = kind
    if (fields.level === null) model.level = null
    else if (typeof fields.level === 'number' && Number.isFinite(fields.level)) model.level = fields.level
    const aliasOf = cleanNullableString(fields.aliasOf)
    if (aliasOf !== undefined) model.aliasOf = aliasOf
    const aliasedBy = cleanNullableString(fields.aliasedBy)
    if (aliasedBy !== undefined) model.aliasedBy = aliasedBy
    if (fields.pinned === true) model.pinned = true
    clean.push(model)
  }
  return clean
}

function readCatalogMap(storage: SpawnModelCatalogStorage | null | undefined): Record<string, unknown> {
  try {
    const raw = storage?.getItem(SPAWN_MODEL_CATALOG_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

export function readRememberedSpawnModels(
  storage: SpawnModelCatalogStorage | null | undefined,
  contextKey: string,
): RememberedSpawnModel[] {
  if (!storage || !contextKey) return []
  return sanitizeSpawnModelCatalog(readCatalogMap(storage)[contextKey])
}

export function rememberSpawnModels(
  storage: SpawnModelCatalogStorage | null | undefined,
  contextKey: string,
  models: readonly unknown[],
): boolean {
  if (!storage || !contextKey) return false
  try {
    const catalogs = readCatalogMap(storage)
    catalogs[contextKey] = sanitizeSpawnModelCatalog(models)
    storage.setItem(SPAWN_MODEL_CATALOG_STORAGE_KEY, JSON.stringify(catalogs))
    // The single browser-wide list this replaces is never read again; drop it
    // so no later code can mistake it for a context's own list.
    storage.removeItem?.(LEGACY_SPAWN_MODEL_CATALOG_KEY)
    return true
  } catch {
    return false
  }
}

export function chooseLabelSpawnModels<Model>({
  contextKey,
  load,
  rememberedModels,
}: {
  contextKey: string
  load: SpawnModelLoad<Model>
  rememberedModels: readonly Model[]
}): { models: readonly Model[]; authoritative: boolean } {
  if (load.status === 'loaded' && load.contextKey === contextKey) {
    return { models: load.models, authoritative: true }
  }
  return { models: rememberedModels, authoritative: false }
}

export function rememberSpawnModelsForLoad<Model>(
  storage: SpawnModelCatalogStorage | null | undefined,
  contextKey: string,
  load: SpawnModelLoad<Model>,
): boolean {
  if (load.status !== 'loaded' || load.contextKey !== contextKey) return false
  return rememberSpawnModels(storage, contextKey, load.models as readonly unknown[])
}
