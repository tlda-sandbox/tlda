import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'

const stored = new Map()
globalThis.window = { __TLDA_CONFIG__: { database: { http: '', ws: '' }, sync: { http: '', ws: '' }, store: { http: '', ws: '' } }, location: new URL('https://tlda.test/') }
globalThis.sessionStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) }

// Each import is a page that has just loaded.
let page = 0
const loadPage = () => import(`../src/livekit/liveSession.ts?page=${++page}`)
beforeEach(() => stored.clear())

test('a reload rejoins the call, still muted', async () => {
  const first = await loadPage()
  assert.equal(first.getLiveSession().intent, false)
  first.joinLiveSession(); first.toggleMute(); first.rememberCall()
  const next = (await loadPage()).getLiveSession()
  assert.deepEqual([next.intent, next.muteIntent, next.status], [true, true, 'connecting'])
})

test('after leaving, a reload stays out', async () => {
  const first = await loadPage()
  first.joinLiveSession(); first.rememberCall(); first.leaveLiveSession()
  assert.equal((await loadPage()).getLiveSession().intent, false)
})

test('a tab last connected long ago does not turn the microphone on', async () => {
  const first = await loadPage()
  first.joinLiveSession(); first.rememberCall()
  const saved = JSON.parse(stored.get('tlda:call'))
  stored.set('tlda:call', JSON.stringify({ ...saved, connectedAt: Date.now() - first.REJOIN_WITHIN_MS - 1 }))
  assert.equal((await loadPage()).getLiveSession().intent, false)
})

test('with Voice and Video both off you have left, and muting is not turning Voice off', async () => {
  const page = await loadPage(), now = () => { const { intent, voiceIntent, cameraIntent, muteIntent } = page.getLiveSession(); return [intent && 'in', voiceIntent && 'voice', cameraIntent && 'video', muteIntent && 'silent'].filter(Boolean).join(' ') }
  const press = action => { page[action](); return now() }
  assert.equal(press('toggleVoice'), 'in voice')
  assert.equal(press('toggleMute'), 'in voice silent')
  assert.equal(press('toggleMute'), 'in voice')
  assert.equal(press('toggleVoice'), '')
  assert.equal(press('toggleCamera'), 'in voice video')
  assert.equal(press('toggleVoice'), 'in video silent')
  assert.equal(press('toggleCamera'), '')
  press('toggleCamera'); press('toggleCamera')
  assert.equal(now(), 'in voice')
  assert.equal(press('toggleVoice'), '')
  // Unmuting on the panel with Voice off turns it on.
  press('toggleCamera'); press('toggleVoice')
  assert.equal(press('toggleMute'), 'in voice video')
})
