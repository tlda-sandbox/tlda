import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

const { window } = new JSDOM('', { url: 'http://localhost/' })
Object.assign(window, { __TLDA_CONFIG__: { name: 'testing', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '' } })
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage })

function screen(width: number, height: number, touch: boolean) {
  Object.defineProperty(window, 'screen', { configurable: true, value: { width, height } })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: touch }) })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { maxTouchPoints: touch ? 5 : 0, userAgent: '' } })
}
screen(1440, 900, false)
// The preferences behind it look for a window as they load.
const { applyDeviceReadabilityOverride, getChatLook, resolveReadabilityProfile } = await import('../src/readabilityProfile.ts')
const { getAllPrefs, getPref, newChatRoomyFocus, setPref } = await import('../src/preferences.ts')

test('a phone draws chats Roomy until told otherwise, and everything else Compact', () => {
  screen(390, 844, true)
  assert.equal(getChatLook('phone'), 'roomy')
  screen(834, 1194, true)
  assert.equal(getChatLook('tablet'), 'compact')
  screen(1440, 900, false)
  assert.equal(getChatLook('laptop'), 'compact')
})

test('the look chosen on one device stays on that device', () => {
  const profiles = applyDeviceReadabilityOverride({}, 'laptop', 'chatLook', 'roomy')
  assert.equal(resolveReadabilityProfile(profiles, 'laptop').chatLook, 'roomy')
  assert.equal(resolveReadabilityProfile(profiles, 'tablet').chatLook, undefined)
})

test('only an unset New chats default follows the look on this device', () => {
  const mode = () => getPref('fleet-chat-default-mode')
  screen(390, 844, true)
  assert.equal(mode(), 'dm-quiet')
  assert.equal(getAllPrefs()['fleet-chat-default-mode'], mode())
  screen(1440, 900, false)
  assert.equal(mode(), 'dm')
  assert.equal(newChatRoomyFocus(), 'discussion-thinking')
  setPref('readability-profiles', { default: { chatLook: 'roomy' } })
  assert.equal(mode(), 'dm-quiet')
  setPref('readability-profiles', applyDeviceReadabilityOverride(getPref('readability-profiles'), 'tablet', 'chatLook', 'compact'))
  assert.equal(getChatLook('tablet'), 'compact')
  assert.equal(mode(), 'dm-quiet')
  for (const [saved, focus] of [
    ['dm-chat', 'discussion'], ['dm-quiet', 'discussion-thinking'], ['dm', 'everything'], ['agent', 'everything'],
  ] as const) {
    setPref('fleet-chat-default-mode', saved)
    for (const chatLook of ['roomy', 'compact'] as const) {
      setPref('readability-profiles', { default: { chatLook } })
      assert.equal(mode(), saved)
      assert.equal(newChatRoomyFocus(), focus)
      assert.equal(getAllPrefs()['fleet-chat-default-mode'], saved)
    }
  }
})
