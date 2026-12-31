/** The browser's task list leaves out agents' briefs and keeps a person's. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { FleetStore } from './fleet-store.mjs'

test('withoutAgentBriefs leaves out the text of tasks assigned to agents only', t => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  t.after(() => store.close?.())
  store.upsertAgent({ id: 'fleet:person', friendly_name: 'person', human: true })
  store.upsertAgent({ id: 'fleet:agent', friendly_name: 'agent' })
  for (const agent of ['fleet:person', 'fleet:agent']) {
    store.upsertTask({ id: `task-${agent}`, agent, description: 'title', message: 'full text', status: 'pending', delegated_at: '2026-01-01T00:00:00Z' })
  }
  const text = options => Object.fromEntries(store.getActiveTasksPage(options).tasks.map(x => [x.agent, [x.description, x.message]]))
  assert.deepEqual(text({ withoutAgentBriefs: true }), { 'fleet:person': ['title', 'full text'], 'fleet:agent': ['title', undefined] })
  assert.deepEqual(text({}), { 'fleet:person': ['title', 'full text'], 'fleet:agent': ['title', 'full text'] })
})
