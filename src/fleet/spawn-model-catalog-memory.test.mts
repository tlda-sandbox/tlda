import {
  chooseLabelSpawnModels,
  readRememberedSpawnModels,
  rememberSpawnModels,
  rememberSpawnModelsForLoad,
  sanitizeSpawnModelCatalog,
  spawnModelCatalogContextKey,
  type RememberedSpawnModel,
} from './spawn-model-catalog-memory.ts'

const loadTestTool = (specifier: string) => import(specifier)
const { default: assert } = await loadTestTool('node:assert/strict')
const { default: test } = await loadTestTool('node:test')

function fakeStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
    values,
  }
}

const mini = { user: 'fleet:reader', project: 'garden-notes', machine: 'mini:testing' }
const air = { ...mini, machine: 'air:testing' }
const miniModels: RememberedSpawnModel[] = [{ alias: 'astra63', id: 'gpt-6.3-astra', aliasedBy: 'astra' }]
const airModels: RememberedSpawnModel[] = [{ alias: 'astra62', id: 'gpt-6.2-astra' }]

test('catalog context changes with user, project and machine', () => {
  const key = spawnModelCatalogContextKey(mini)
  assert.notEqual(key, spawnModelCatalogContextKey(air))
  assert.notEqual(key, spawnModelCatalogContextKey({ ...mini, user: 'fleet:other' }))
  assert.notEqual(key, spawnModelCatalogContextKey({ ...mini, project: 'other-doc' }))
})

test('a remembered list is used only for its own context while the next machine loads', () => {
  const storage = fakeStorage()
  const miniKey = spawnModelCatalogContextKey(mini)
  const airKey = spawnModelCatalogContextKey(air)
  rememberSpawnModels(storage, miniKey, miniModels)
  rememberSpawnModels(storage, airKey, airModels)

  // The loader keeps the previous machine's live models while fetching; the
  // labels must not. While air loads, only air's remembered list may show.
  const chosen = chooseLabelSpawnModels({
    contextKey: airKey,
    load: { status: 'loading', contextKey: airKey, models: miniModels },
    rememberedModels: readRememberedSpawnModels(storage, airKey),
  })
  assert.deepEqual(chosen.models.map(m => m.alias), ['astra62'])
  assert.equal(chosen.authoritative, false)
  assert.deepEqual(readRememberedSpawnModels(storage, spawnModelCatalogContextKey({ ...air, user: 'fleet:other' })), [])
})

test('a successful empty response replaces the remembered list', () => {
  const storage = fakeStorage()
  const key = spawnModelCatalogContextKey(mini)
  rememberSpawnModels(storage, key, miniModels)

  const load = { status: 'loaded' as const, contextKey: key, models: [] }
  const chosen = chooseLabelSpawnModels({ contextKey: key, load, rememberedModels: readRememberedSpawnModels(storage, key) })
  assert.deepEqual(chosen.models, [])
  assert.equal(chosen.authoritative, true)
  assert.equal(rememberSpawnModelsForLoad(storage, key, load), true)
  assert.deepEqual(readRememberedSpawnModels(storage, key), [])
})

test('a failed load neither replaces the remembered list nor proves it', () => {
  const storage = fakeStorage()
  const key = spawnModelCatalogContextKey(mini)
  rememberSpawnModels(storage, key, miniModels)

  const load = { status: 'failed' as const, contextKey: key, models: [] }
  const chosen = chooseLabelSpawnModels({ contextKey: key, load, rememberedModels: readRememberedSpawnModels(storage, key) })
  assert.deepEqual(chosen.models.map(m => m.alias), ['astra63'])
  assert.equal(chosen.authoritative, false)
  assert.equal(rememberSpawnModelsForLoad(storage, key, load), false)
  assert.deepEqual(readRememberedSpawnModels(storage, key).map(m => m.alias), ['astra63'])
})

test('stored display fields are validated before they can reach a label', () => {
  const clean = sanitizeSpawnModelCatalog([
    { alias: 'astra', id: 'gpt-6.3-astra', description: { text: 'object' }, group: 7, level: 'high', aliasOf: 'astra63', aliasedBy: 9, pinned: 'yes' },
    { alias: 42, id: 'dropped' },
    null,
    'astra63',
  ])
  assert.deepEqual(clean, [{ alias: 'astra', id: 'gpt-6.3-astra', aliasOf: 'astra63' }])

  const storage = fakeStorage()
  const key = spawnModelCatalogContextKey(mini)
  storage.setItem('tlda-spawn-model-catalogs', JSON.stringify({
    [key]: [{ alias: 'sonnet', description: ['array'], level: Number.NaN }],
  }))
  // NaN arrives through JSON as null, which the live list also uses.
  assert.deepEqual(readRememberedSpawnModels(storage, key), [{ alias: 'sonnet', level: null }])
})
