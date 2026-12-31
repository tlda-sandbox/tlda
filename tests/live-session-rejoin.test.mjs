import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'

const stored = new Map()
globalThis.window = { __TLDA_CONFIG__: { database: { http: '', ws: '' }, sync: { http: '', ws: '' }, store: { http: '', ws: '' } }, location: new URL('https://tlda.test/') }
globalThis.sessionStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) }

// Each import is a page that has just loaded.
const { getLiveCollaboratorAudioState, setIncludeCollaborators } = await import('../src/livekit/liveCollaboratorAudio.ts')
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

test('writing down what the others say is chosen for one call, and lasts through a reload of it', async () => {
  const included = () => getLiveCollaboratorAudioState().includeCollaborators
  const first = await loadPage()
  first.joinLiveSession(); first.rememberCall()
  assert.equal(included(), false)
  setIncludeCollaborators(true)
  const next = await loadPage()
  assert.equal(included(), true)
  next.leaveLiveSession(); next.joinLiveSession()
  assert.equal(included(), false)
  setIncludeCollaborators(true); stored.delete('tlda:call')
  await loadPage()
  assert.equal(included(), false)
})
