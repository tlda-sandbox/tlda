import assert from 'node:assert/strict'
import test from 'node:test'
import { startupProblemText, whoStarted } from './agent-startup-problem.mjs'

const rows = {
  'fleet:ann': { id: 'fleet:ann', human: true },
  'fleet:chief': { id: 'fleet:chief', metadata: { minted_by: 'fleet:ann' } },
  'fleet:retired': { id: 'fleet:retired', dead: true, metadata: { minted_by: 'fleet:ann' } },
  'fleet:a': { id: 'fleet:a', dead: true, metadata: { minted_by: 'fleet:b' } },
  'fleet:b': { id: 'fleet:b', dead: true, metadata: { minted_by: 'fleet:a' } },
}
const started = minted_by => whoStarted({ id: 'fleet:new', metadata: { minted_by } },
  { getAgent: async id => rows[id] ?? null, fallback: 'fleet:server' })

test('whoever started an agent is told, or the nearest one above them still here', async () => {
  assert.equal(await started('fleet:ann'), 'fleet:ann')
  assert.equal(await started('fleet:chief'), 'fleet:chief')
  assert.equal(await started('fleet:retired'), 'fleet:ann')
  for (const nobody of [undefined, 'fleet:missing', 'fleet:a', 'fleet:new']) assert.equal(await started(nobody), 'fleet:server', String(nobody))
})

test('the message says whether the agent stopped or what it is waiting on', () => {
  assert.match(startupProblemText('writer', { stopped: true, text: 'Wrong folder.' }), /`writer` did not start\.\*\* Wrong folder\./)
  const waiting = startupProblemText('writer', { stopped: false, text: 'New MCP server found' }, '2026-12-25T09:00:00Z')
  assert.match(waiting, /`writer` is waiting at a question/)
  assert.match(waiting, /tlda agent attach writer/)
  assert.match(waiting, /New MCP server found/)
})
