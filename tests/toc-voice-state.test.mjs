import assert from 'node:assert/strict'
import test from 'node:test'
import { voiceControlStrings } from '../src/panels/tocVoiceState.ts'

// The TOC voice control's label and hover-title are two readings of one state.
// They used to read different sources — the label from intent (intent/voiceIntent),
// the title from runtime (micOn) — so the control could claim "Voice on" while
// offering "Unmute your voice", with no room at all. Both now come from this one
// derivation, and a failed join renders the error state the controller promises
// ("Recover into visible TOC error state") instead of reading as never-tried.

const BASE = { intent: false, voiceIntent: false, cameraIntent: false, status: 'idle', error: null, configProbeFailed: false, micBlocked: false }

test('idle reads Voice off and offers to join', () => {
  const s = voiceControlStrings(BASE)
  assert.equal(s.label, 'Voice off')
  assert.match(s.title, /Join the live voice room/)
  assert.equal(s.active, false)
  assert.equal(s.failed, false)
})

test('joined reads Voice on, and turning it off leaves unless the camera is on', () => {
  const s = voiceControlStrings({ ...BASE, intent: true, voiceIntent: true, status: 'connected' })
  assert.equal(s.label, 'Voice on')
  assert.equal(s.title, 'Leave the live voice room')
  assert.equal(s.active, true)
  assert.equal(s.failed, false)
  assert.equal(voiceControlStrings({ ...BASE, intent: true, voiceIntent: true, cameraIntent: true, status: 'connected' }).title, 'Turn your voice off')
})

test('joined with only the camera on reads Voice off and offers it — the two readings agree', () => {
  const s = voiceControlStrings({ ...BASE, intent: true, cameraIntent: true, status: 'connected' })
  assert.equal(s.label, 'Voice off')
  assert.equal(s.title, 'Turn your voice on')
  assert.equal(s.active, false)
  assert.equal(s.failed, false)
})

test('a failed join is a visible error state, not a quiet Voice off', () => {
  const s = voiceControlStrings({ ...BASE, status: 'error', error: 'LiveKit token failed (503)' })
  assert.equal(s.failed, true)
  assert.equal(s.label, "Couldn't join")
  assert.match(s.title, /Couldn't join/)
  assert.match(s.title, /LiveKit token failed \(503\)/)
  assert.match(s.title, /retry/i)
})

test('the error state wins over intent — a stale joined flag never paints over a failure', () => {
  const s = voiceControlStrings({ ...BASE, intent: true, status: 'error', error: 'boom' })
  assert.equal(s.failed, true)
  assert.equal(s.label, "Couldn't join")
})

test('a connected voice control can say the caller is alone', () => {
  const connected = { ...BASE, status: 'connected', intent: true, voiceIntent: true }
  assert.equal(voiceControlStrings(connected, true).label, 'Voice on · just you')
  assert.equal(voiceControlStrings(connected, false).label, 'Voice on')
  assert.equal(voiceControlStrings({ ...connected, voiceIntent: false }, true).label, 'Voice off')
})

test('a microphone refusal takes precedence after joining', () => {
  const s = voiceControlStrings({ ...BASE, status: 'connected', intent: true, voiceIntent: true, micBlocked: true }, true)
  assert.equal(s.label, 'Mic blocked')
  assert.match(s.title, /Leave the live voice room/)
  assert.equal(s.failed, true)
})

test('a failed configuration request leaves a visible retry', () => {
  const s = voiceControlStrings({ ...BASE, configProbeFailed: true })
  assert.equal(s.label, 'Voice unavailable')
  assert.match(s.title, /check again/)
  assert.equal(s.failed, true)
})
