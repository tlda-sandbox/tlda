import assert from 'node:assert/strict'
import test from 'node:test'
import { hostedWorkerLine } from './hosted-worker-line.mjs'

test('a worker is called running only while the report is fresh', () => {
  const now = Date.parse('2026-12-31T03:00:00Z')
  const line = (minutes, extra = {}) => hostedWorkerLine({ metadata: { hosted_worker: { status: 'running', seen_at: new Date(now - minutes * 60_000).toISOString(), ...extra } } }, now)
  assert.equal(line(0).state, 'running, seen just now')
  assert.equal(line(29).state, 'running, seen 29 min ago')
  assert.equal(line(40).state, 'last seen 40 min ago')
  assert.equal(line(300).state, 'last seen 5 h ago')
  assert.equal(line(300, { status: 'failed' }).state, 'failed, seen 5 h ago')
  assert.equal(line(1, { seen_at: 'x' }).state, 'last seen at an unknown time')
  assert.equal(line(1, { link: 'javascript:x' }).link, null)
  assert.equal(hostedWorkerLine({ metadata: {} }), null)
})
