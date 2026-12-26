import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({ load(url, context, next) {
  if (!url.endsWith('/src/fleet/fleet-data.mjs')) return next(url, context)
  return { format: 'module', shortCircuit: true, source: `
    export const getDeviceId = () => 'laptop'
    export const fleetEphemeral = async () => structuredClone(globalThis.__saved)
    export const fleetDurable = async (type, body) => { globalThis.__sent.push({ type, ...body }); return { ok: true } }
  ` }
} })
const sent = globalThis.__sent = []
globalThis.__saved = { 'readability-profiles': { default: { fontSize: 14, chatAspect: 0.7 }, ipad: { focus: 'discussion' } }, 'fleet-layout-slots': { ipad: { 1: [] } }, 'thread-tail-messages': 2 }
const { getPref, loadPrefs, setPref } = await import('../src/preferences.ts')
const { resetDeviceReadabilityOverrides, setDeviceReadabilityOverride, setGlobalReadabilitySetting } = await import('../src/readabilityProfile.ts')
const last = () => { const { type, user, ...rest } = sent.pop(); assert.deepEqual([type, user, sent.length], ['prefs-set', 'fleet:skip', 0]); return rest }

test('a setting with an entry for each device sends only what changed', async () => {
  await loadPrefs('fleet:skip')
  const key = 'readability-profiles'
  assert.deepEqual(last(), { key, changes: [[['default', 'chatAspect']], [['default', 'columnAspect'], 0.7]] }, 'moving a retired setting, too')

  setGlobalReadabilitySetting('focus', 'everything', 'ipad')
  assert.deepEqual(last(), { key, changes: [[['default', 'focus'], 'everything'], [['ipad', 'focus']]] })
  assert.equal(getPref(key).default.focus, 'everything')
  setDeviceReadabilityOverride('laptop', 'fontSize', 18)
  assert.deepEqual(last(), { key, changes: [[['laptop', 'fontSize'], 18]] })
  resetDeviceReadabilityOverrides('laptop')
  assert.deepEqual(last(), { key, changes: [[['laptop']]] })

  setPref('fleet-layout-slots', { ...getPref('fleet-layout-slots'), laptop: { 2: [] } })
  assert.deepEqual(last(), { key: 'fleet-layout-slots', changes: [[['laptop', '2'], []]] })
  setPref('fleet-layout-slots', { ...getPref('fleet-layout-slots') })
  assert.equal(sent.length, 0, 'no change, nothing to save')

  setPref('thread-tail-messages', 3)
  assert.deepEqual(last(), { key: 'thread-tail-messages', value: 3 })
})
