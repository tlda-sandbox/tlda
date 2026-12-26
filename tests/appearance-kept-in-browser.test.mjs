import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({ load(url, context, next) {
  if (!url.endsWith('/src/fleet/fleet-data.mjs')) return next(url, context)
  return { format: 'module', shortCircuit: true, source: `
    export const getDeviceId = () => 'laptop'
    export const fleetEphemeral = async () => structuredClone(globalThis.__saved)
    export const fleetDurable = async (type, body) => { globalThis.__sent.push(body); return { ok: true } }
  ` }
} })
const storage = new Map([['tlda:appearance', JSON.stringify({ 'readability-profiles': { default: { fontSize: 22 } } })]])
globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value) } }
const sent = globalThis.__sent = []
const { keepPrefsInBrowser, loadPrefs } = await import('../src/preferences.ts')
const { getReadabilityProfile, setGlobalReadabilitySetting } = await import('../src/readabilityProfile.ts')

test('text starts at the size it had last time here, then takes what the server has', async () => {
  const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8')
  const keep = main.indexOf("keepPrefsInBrowser(['readability-profiles'], 'tlda:appearance')")
  assert.ok(keep > 0 && keep < main.indexOf('createRoot('), 'the app does it before it draws anything')

  const stop = keepPrefsInBrowser(['readability-profiles'], 'tlda:appearance')
  assert.equal(getReadabilityProfile().fontSize, 22)

  // Changed on another device since, and somebody else's look is not carried over.
  globalThis.__saved = { 'readability-profiles': { default: { fontSize: 17 } } }
  await loadPrefs('fleet:skip')
  assert.equal(getReadabilityProfile().fontSize, 17)
  setGlobalReadabilitySetting('focus', 'discussion')
  assert.deepEqual(sent.pop().changes, [[['default', 'focus'], 'discussion']], 'the old size is not sent back')
  assert.deepEqual(JSON.parse(storage.get('tlda:appearance'))['readability-profiles'].default, { fontSize: 17, focus: 'discussion' })
  globalThis.__saved = {}
  await loadPrefs('fleet:somebody-else')
  assert.equal(getReadabilityProfile().fontSize, 14)
  stop()
})
