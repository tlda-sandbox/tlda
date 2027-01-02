// A web chat that tlda can start: what the server knows of it, and what it gets when it comes back.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createHostedEvents } from './hosted-events.mjs'
import { webChatLine } from '../../shared/web-chat.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-web-chat-'))
process.env.TLDA_CONFIG_DIR = root
writeFileSync(join(root, 'server.yaml'), '{}\n')
const { FleetStoreClient } = await import('./fleet-store-client.mjs')
after(() => rmSync(root, { recursive: true, force: true }))

const token = randomBytes(32).toString('hex'), connector = 'fleet:gemini-connector'
const MINUTE = 60_000
const config = (chatLogin = {}) => ({ namespace: 'n', callbackOrigins: [], bindings: [{ recipientId: connector, hostedThreadId: 'gemini', tokenEnv: 'TOK', initializeClient: true,
  chatLogin: { prefix: 'gemini', ...chatLogin }, chatMessages: 'all', chatMessagesSince: '2026-12-22T00:00:00Z', fleetRead: true, fleetChat: { mode: 'local' } }] })

async function setup(t, { chatLogin, binding } = {}) {
  const store = new FleetStoreClient(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  await store.upsertAgent({ id: 'fleet:peer', friendly_name: 'peer', dead: false, human: false })
  const f = { store, clock: Date.now(), changed: [] }
  f.service = createHostedEvents({ ...config(chatLogin), bindings: config(chatLogin).bindings.map(entry => ({ ...entry, ...binding })) }, { fleetStore: store, fleetSearchStore: store, studentProject: () => false, environment: { TOK: token }, now: () => f.clock, onClaim: id => f.changed.push(id) })
  await f.service.rehydrate()
  const holders = await f.service.authenticateOwner('Bearer ' + token)
  f.call = async (name, args = {}) => {
    const { binding } = await f.service.resolveRequest(holders, null, 'tools/call', { name, arguments: args })
    return (await f.service.toolResult(binding, name, args)).structuredContent
  }
  // Mail arrives as in the real dispatcher: stored, then notified.
  f.mail = async (to, text = 'hi', at = f.clock) => {
    const id = Number((await store.insertEventRecord({ type: 'chat', from: 'fleet:peer', to, text, timestamp: new Date(at).toISOString(), unread: true }, { notify: false })).id)
    await f.service.notify(to, { sourceEventId: id })
    return id
  }
  f.start = (name, model) => f.service.startWebChat({ place: 'google', ...(model ? { model } : {}), name, launchedBy: 'fleet:peer' })
  f.line = async id => webChatLine(await store.getAgent(id), f.clock)
  return f
}

test('its row says where it is, from the start to a stop', async t => {
  const f = await setup(t)
  assert.deepEqual(f.service.webChatPlaces(), ['google'])
  const { agent_id: id } = await f.start('reader')
  const row = await f.store.getAgent(id)
  assert.equal(row.friendly_name, 'reader'); assert.equal(row.metadata.model, 'carbon')
  assert.equal(await f.line(id), null, 'a new one is an ordinary row')
  await f.start('other', 'helium')
  assert.deepEqual((await f.service.webChats()).map(chat => [chat.name, chat.model]).sort(), [['other', 'helium'], ['reader', 'carbon']], 'the bot is told the model')
  await assert.rejects(f.start('third', 'opus'), /refused: google has carbon, neon, helium, not opus/)
  await f.mail(id)
  assert.equal(await f.line(id), 'Starting, takes about ten minutes')
  f.clock += 21 * MINUTE
  assert.match(await f.line(id), /^Unread since \d+:\d\d [AP]M, and it hasn't started\. Gemini may be asking you for permission$/)
  const { session_key } = await f.call('reattach', { agent: 'reader' })
  assert.equal(await f.line(id), null)
  assert.ok((await f.store.getAgent(id)).metadata.web_chat.first_login_at)
  const { messages, fetched_receipt } = await f.call('inbox', { session_key })
  f.clock += 9 * MINUTE; assert.equal(await f.line(id), null)
  f.clock += 2 * MINUTE; assert.match(await f.line(id), /^Nothing since .*isn't marked done\. Gemini may be asking/)
  await f.call('ack_inbox', { session_key, fetched_receipt, event_ids: messages.map(message => message.id) })
  f.clock += 60 * MINUTE; assert.equal(await f.line(id), null)
  await f.mail(id)
  assert.match(await f.line(id), /^Unread since \S+ [AP]M$/)
  assert.ok(f.changed.includes(id), 'the row is sent again')
})

test('what a bot is told: names, ids and times, only of mail the chat may read, and never text', async t => {
  const f = await setup(t), { agent_id: id } = await f.start('reader')
  await f.mail(id, 'from before its date', Date.parse('2026-12-01T00:00:00Z'))
  assert.deepEqual(await f.service.webChats(), [{ agent_id: id, name: 'reader', connector, model: 'carbon', unread: [], called_at: null, mail_taken: null }])
  const a = await f.mail(id, 'the secret plan'); f.clock += MINUTE; const b = await f.mail(id, 'more')
  let [chat] = await f.service.webChats()
  assert.deepEqual(chat.unread.map(mail => mail.id), [a, b]); assert.equal(chat.unread[1].at, new Date(f.clock).toISOString())
  assert.doesNotMatch(JSON.stringify(chat), /secret|more|before its date/)
  const { session_key } = await f.call('reattach', { agent: 'reader' })
  const { fetched_receipt } = await f.call('inbox', { session_key })
  ;[chat] = await f.service.webChats()
  assert.equal(chat.called_at, new Date(f.clock).toISOString()); assert.deepEqual(chat.mail_taken.ids, [a, b])
  // A part of it acknowledged, and then the rest.
  await f.call('ack_inbox', { session_key, fetched_receipt, event_ids: [a] })
  ;[chat] = await f.service.webChats()
  assert.deepEqual(chat.mail_taken.ids, [b]); assert.deepEqual(chat.unread.map(mail => mail.id), [b])
  await f.call('ack_inbox', { session_key, fetched_receipt, event_ids: [b] })
  ;[chat] = await f.service.webChats()
  assert.equal(chat.mail_taken, null); assert.deepEqual(chat.unread, [])
  assert.equal((await f.store.getAgent(id)).metadata.web_chat_unread_since, null)
  await f.store.markDead(id)
  assert.deepEqual(await f.service.webChats(), [])
})

test('mail can be acknowledged two hours after it was fetched, and not later', async t => {
  const f = await setup(t), { agent_id: id } = await f.start('reader'), event = await f.mail(id)
  const { session_key } = await f.call('reattach', { agent: 'reader' })
  const { fetched_receipt } = await f.call('inbox', { session_key })
  f.clock += 121 * MINUTE
  await assert.rejects(f.call('ack_inbox', { session_key, fetched_receipt, event_ids: [event] }), /Call inbox again/)
  const again = await f.call('inbox', { session_key })
  f.clock += 119 * MINUTE
  assert.deepEqual((await f.call('ack_inbox', { session_key, fetched_receipt: again.fetched_receipt, event_ids: [event] })).event_ids, [event])
})

test('starting one is refused without a connector for it, or when the connector is full', async t => {
  const off = await setup(t, { chatLogin: { prefix: 'claude-ai' } })
  assert.deepEqual(off.service.webChatPlaces(), [])
  await assert.rejects(off.start('x'), /^Error: refused: this server has no connector for google/)
  const full = await setup(t, { chatLogin: { maxAgents: 1 } })
  await full.start('a')
  await assert.rejects(full.start('b'), /refused: 1 of these chats/)
})

test('a run that takes an agent over gets its open tasks and the last messages with whoever waits', async t => {
  const f = await setup(t), { agent_id: id } = await f.start('reader')
  await f.store.upsertAgent({ id: 'fleet:other', friendly_name: 'other', dead: false, human: false })
  const say = async (from, to, text, { unread = false, at = f.clock, type = 'chat' } = {}) => Number((await f.store.insertEventRecord({ type, from, to, text, timestamp: new Date(at).toISOString(), unread }, { notify: false })).id)
  await f.store.upsertTask({ id: 'task-1', agent: id, description: 'Read the proof', message: 'Look at step 3. ' + 'x'.repeat(5000), delegated_by: 'fleet:peer', delegated_at: new Date(f.clock).toISOString(), status: 'pending', success_criteria: ['every step checked'] })
  await f.store.upsertTask({ id: 'task-old', agent: id, description: 'Too old to show', delegated_by: 'fleet:peer', delegated_at: '2026-12-01T00:00:00Z', status: 'pending' })
  await say('fleet:peer', id, 'from before its date', { at: Date.parse('2026-12-01T00:00:00Z') })
  for (let i = 1; i <= 12; i++) await say(i % 2 ? 'fleet:peer' : id, i % 2 ? id : 'fleet:peer', `turn ${i}`)
  await say('fleet:other', id, 'somebody who is not waiting')
  const waiting = await say('fleet:peer', id, 'the new question', { unread: true })
  const back = await f.call('reattach', { agent: 'reader' })
  assert.equal(back.unread_count, 1)
  assert.deepEqual(back.open_tasks.map(task => task.id), ['task-1'])
  assert.match(back.open_tasks[0].text, /^Read the proof\nLook at step 3/); assert.equal(back.open_tasks[0].text_truncated, true)
  assert.deepEqual(back.earlier_messages.map(row => row.with), ['fleet:peer'])
  const [{ messages }] = back.earlier_messages
  assert.equal(messages.length, 10)
  assert.match(messages[0].text, /turn 3$/); assert.match(messages.at(-1).text, /turn 12$/)
  assert.ok(messages.some(message => message.from === id), 'its own side of the conversation too')
  assert.ok(!messages.some(message => message.id === waiting), 'new mail stays in inbox')
  assert.doesNotMatch(JSON.stringify(back), /from before its date|Too old|not waiting/)
  // Long messages: the newest stay, and the whole answer stays small.
  for (let i = 0; i < 10; i++) await say(id, 'fleet:peer', `long ${i} ` + 'y'.repeat(20_000))
  const long = await f.call('reattach', { agent: 'reader' }), rows = long.earlier_messages[0].messages
  assert.match(rows.at(-1).text, /long 9/); assert.equal(rows.at(-1).text_truncated, true)
  assert.ok(JSON.stringify(long).length < 30_000)
  assert.equal((await f.call('login', { session_key: long.session_key })).open_tasks, undefined)
})

test('a chat that reads only its own conversations gets those back, and no tasks', async t => {
  const chatExcludedAgentsFile = join(root, 'excluded'); writeFileSync(chatExcludedAgentsFile, 'fleet:nobody\n', { mode: 0o600 })
  const f = await setup(t, { binding: { chatMessages: 'own', chatMessagesSince: undefined, chatExcludedAgentsFile } }), { agent_id: id } = await f.start('reader')
  await f.store.upsertAgent({ id: 'fleet:peer', friendly_name: 'peer', dead: false, human: false, registered_at: '2026-01-01T00:00:00Z' })
  await f.store.upsertTask({ id: 'task-1', agent: id, description: 'Read the proof', delegated_by: 'fleet:peer', delegated_at: new Date(f.clock).toISOString(), status: 'pending' })
  await f.store.insertEventRecord({ type: 'chat', from: id, to: 'fleet:peer', text: 'what I said', timestamp: new Date(f.clock).toISOString() }, { notify: false })
  await f.mail(id, 'the new question')
  const back = await f.call('reattach', { agent: 'reader' })
  assert.equal(back.unread_count, 1)
  assert.equal(back.open_tasks, undefined); assert.doesNotMatch(JSON.stringify(back), /Read the proof/)
  assert.match(JSON.stringify(back.earlier_messages), /what I said/)
})
