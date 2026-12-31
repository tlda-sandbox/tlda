import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({ load(url, context, next) {
  if (!/\/src\/(fleet-data-adapter\.ts|fleet\/fleet-data\.mjs)$/.test(url)) return next(url, context)
  return { format: 'module', shortCircuit: true, source: 'export const searchFleet = null, fleetEphemeral = null, getFleetAgents = () => [], getDeviceId = () => null, getHumanId = () => null, fleetDurable = null' }
} })
const { resolveInitialChatAgent, resolveRecentConversationAgents } = await import('../src/initialChatAgent')

const AGENTS = [
  { id: 'fleet:writer', friendly_name: 'writer', labels: [] },
  { id: 'fleet:retired', friendly_name: 'retired', labels: [], dead: true },
  { id: 'fleet:dev', friendly_name: 'dev', labels: ['bot'] },
  { id: 'fleet:quiet-bot', friendly_name: 'quiet-bot', labels: [], metadata: { kind: 'bot' } },
  { id: 'fleet:prof', friendly_name: 'prof', human: true, labels: [] },
]
const chat = (from: string, ...recipients: string[]) => ({ from, recipients })
/** Who `me` gets, given their own newest chat and everybody's, newest first. */
async function pick(mine: object[], everybody: object[]) {
  const asked: { limit?: number; agent?: string; filterExpression?: string }[] = []
  const chosen = await resolveInitialChatAgent('fleet:me', {
    search: async (_query, limit, filters) => { asked.push({ limit, ...filters }); return filters?.agent ? mine : everybody },
    describe: async ids => { assert.ok(ids.length <= 20, 'the server refuses more'); return AGENTS.filter(agent => ids.includes(agent.id)) },
  })
  return { chosen, asked }
}

test('someone new gets the agent anybody last spoke to, past bots and people', async () => {
  const { chosen, asked } = await pick([], [
    chat('fleet:quiet-bot', 'fleet:prof'), chat('fleet:dev', 'fleet:prof'), chat('fleet:prof', 'fleet:writer'), chat('fleet:prof', 'fleet:retired'),
  ])
  assert.equal(chosen, 'fleet:writer')
  assert.equal(asked[1].filterExpression, '!from:fleet:tlda & !bot')
  assert.equal((await pick([], [chat('fleet:retired', 'fleet:prof'), chat('fleet:writer', 'fleet:prof')])).chosen, 'fleet:retired', 'a retired agent is still who was last spoken to')
})

test('someone who has spoken to anybody gets them back, whoever they are, in one search', async () => {
  for (const id of ['fleet:writer', 'fleet:retired', 'fleet:dev']) {
    const { chosen, asked } = await pick([chat('fleet:me', id)], [chat('fleet:prof', 'fleet:writer')])
    assert.deepEqual([chosen, asked.length], [id, 1])
  }
  assert.equal((await pick([chat('fleet:writer', 'fleet:me')], [])).chosen, 'fleet:writer')
})

test('with no agent to be found, the chat is their own', async () => {
  assert.equal((await pick([], [])).chosen, 'fleet:me')
  assert.equal((await pick([], [chat('fleet:dev', 'fleet:prof'), chat('fleet:gone')])).chosen, 'fleet:me')
  const crowd = Array.from({ length: 30 }, (_, i) => `fleet:stranger-${i}`)
  assert.equal((await pick([], [chat('fleet:dev', ...crowd)])).chosen, 'fleet:me')
})

test('resolveRecentConversationAgents orders user conversations newest-first and chunks describe calls to <=20 ids', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => chat('fleet:me', `fleet:agent-${i}`))
  const chunkSizes: number[] = []
  const list = await resolveRecentConversationAgents('fleet:me', 30, {
    search: async () => rows,
    contacts: async () => [],
    describe: async ids => {
      chunkSizes.push(ids.length)
      assert.ok(ids.length <= 20, 'describe chunk exceeds server cap of 20')
      return ids.map(id => ({ id, friendly_name: `name-${id.slice('fleet:'.length)}`, labels: [] }))
    },
  })
  assert.deepEqual(chunkSizes, [20, 5])
  assert.equal(list.length, 25)
  assert.deepEqual(list[0], { id: 'fleet:agent-0', name: 'name-agent-0' })
  assert.deepEqual(list[24], { id: 'fleet:agent-24', name: 'name-agent-24' })
})

test('a busy hour with a few agents does not push everybody else off the list', async () => {
  const rows = [chat('fleet:me', 'fleet:unanswered'), ...Array.from({ length: 89 }, () => chat('fleet:chief', 'fleet:me'))]
  const list = await resolveRecentConversationAgents('fleet:me', 4, {
    search: async () => rows,
    contacts: async () => ['fleet:chief', 'fleet:tlda', 'fleet:me', 'fleet:dot', 'fleet:writer', 'fleet:too-many'].map(agentId => ({ agentId })),
    describe: async ids => ids.map(id => ({ id, friendly_name: id.slice(6), labels: [] })),
  })
  assert.deepEqual(list.map(agent => agent.name), ['unanswered', 'chief', 'dot', 'writer'])
})
