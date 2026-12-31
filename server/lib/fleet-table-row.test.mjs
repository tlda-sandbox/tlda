// The agents list gets trimmed rows, because the main thread stops while it
// receives them. The page made from them must be the page the full rows give.
import assert from 'node:assert/strict'
import test from 'node:test'
import { projectAgentRuntimeStatus } from './agent-runtime-status.mjs'
import { createDaemonTransport } from './daemon-transport.mjs'
import { fleetTableRow, readFleetRoster } from './fleet-roster-page.mjs'

const at = n => `2026-01-0${n}T00:00:00.000Z`
const heavy = { permissionGrant: { read: Array(50).fill('/x') }, notes: 'n'.repeat(2000), session_id: 's' }
const health = { state: 'degraded', boundary: 'watch-stat-failed', reason: 'why', ts: at(1) }
const agents = [
  { id: 'fleet:a', friendly_name: 'alpha', labels: ['reviewers', 'project:p'], last_seen: at(3), last_active: at(3), route_daemon_key: 'box:t', daemon_key: 'box:t',
    metadata: { ...heavy, model: 'opus', inboxStatus: 'reading', inboxStatusTag: 'x', deliveryChannel: 'channel', activityHealth: health, activityHealthIncidents: { k: { ...health, raisedAt: at(1), clearedAt: null } } } },
  { id: 'fleet:b', friendly_name: 'beta', pretty_name: 'Beta', parent_agent_id: 'fleet:a', labels: [], last_seen: at(2), last_active: null, usage_limit: { at: at(2), text: 'limit' }, metadata: { ...heavy, cwd: '/work/p', hidden: true, daemon_key: 'old:t' } },
  { id: 'fleet:c', friendly_name: null, labels: ['q'], last_seen: null, metadata: { ...heavy, project: 'q', cloud_machine: 'cloud-a', cloud_session_id: 'session_1' } },
  { id: 'fleet:g', friendly_name: 'gem', labels: [], last_seen: at(1), metadata: { doc: 'p', cloud_session_provider: 'agy', agy_launch: { conversationId: 'c1', prompt: 'long' } } },
  { id: 'fleet:p', friendly_name: 'person', human: true, labels: [], last_seen: at(4), metadata: heavy },
].map(agent => ({ human: false, dead: false, registered_at: at(1), ...agent }))
const shells = [{ id: 'fleet:s', friendly_name: 'started', labels: ['project:p'], human: false, dead: false, last_seen: at(1), metadata: { ...heavy, shell: true, model: 'opus' } }]

test('every kind of agents-list read is the same from trimmed rows as from full ones', async () => {
  const transport = createDaemonTransport({ startedAt: at(1) })
  const awake = new Set(['fleet:a'])
  const stamp = agent => ({ ...agent, runtime_status: projectAgentRuntimeStatus(agent, awake.has(agent.id) ? { liveness: 'alive', liveness_source: 'test', activity: 'working', activity_at: at(3) } : null, { nowMs: Date.parse(at(5)) }) })
  const store = row => ({
    getAgent: async id => agents.find(agent => agent.id === id) || null,
    resolveAgentQuery: async () => [], getAgentsByIds: async () => [], getDeadAgents: async () => [],
    getChatCounterpartIdsForCandidates: async (_human, ids) => ids.filter(id => id !== 'fleet:c'),
    getAgentActivityPage: async () => ({ matched: true, matchedAt: at(3), nextCursor: null, rawRows: 1 }),
    getFleetTableSnapshot: async () => ({ roster: agents.map(row).map(stamp), pendingShells: shells.map(row).map(stamp), pendingCount: 1, wholeFleet: { total: 9, dead: 3 } }),
  })
  const options = { knownProjects: ['p', 'q'], projectAgent: agent => transport.projectAgent(agent) }
  const queries = [{}, { options: '1' }, { find: 'bet' }, { find: 'opus' }, { project: 'p' }, { project: 'q' }, { order: 'id', limit: '2' },
    { filter: 'awake & !human' }, { filter: 'hibernating' }, { filter: 'model:opus' }, { filter: 'reviewers | started' }, { filter: 'unknown' },
    { talkedWith: 'fleet:p' }, { activeSince: at(1) }]
  for (const query of queries) {
    const ages = page => JSON.parse(JSON.stringify(page, (key, value) => (key === 'last_seen_ago_s' && value != null ? 'age' : value)))
    const full = ages(await readFleetRoster(store(agent => agent), query, options))
    assert.deepEqual(ages(await readFleetRoster(store(fleetTableRow), query, options)), full, JSON.stringify(query))
  }
  assert.ok(JSON.stringify(fleetTableRow(agents[0])).length < JSON.stringify(agents[0]).length / 3)
})
