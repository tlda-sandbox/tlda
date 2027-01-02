// A web chat that an email starts: when one is sent, when it is not, and what it says.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createHostedEvents } from './hosted-events.mjs'
import { createEmailNoticeSender, sendByScript } from './hosted-email-notice.mjs'
import { validateHostedEventsConfig } from '../../shared/hosted-events-config.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { webChatLine } from '../../shared/web-chat.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-hosted-email-notice-'))
process.env.TLDA_CONFIG_DIR = root
writeFileSync(join(root, 'server.yaml'), '{}\n')
const { FleetStoreClient } = await import('./fleet-store-client.mjs')
after(() => rmSync(root, { recursive: true, force: true }))

const token = randomBytes(32).toString('hex'), connector = 'fleet:gemini-connector', OWNER = 'owner+tlda@example.com'
const MINUTE = 60_000, HOUR = 60 * MINUTE
const config = (chatLogin = {}) => ({ namespace: 'n', callbackOrigins: [], bindings: [{ recipientId: connector, hostedThreadId: 'gemini', tokenEnv: 'TOK', initializeClient: true,
  chatLogin: { prefix: 'gemini', email: OWNER, ...chatLogin }, chatMessages: 'all', chatMessagesSince: '2026-12-22T00:00:00Z', fleetRead: true, fleetChat: { mode: 'local' } }] })

async function setup(t, { chatLogin, sendEmail, fetchScript } = {}) {
  const store = new FleetStoreClient(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  await store.upsertAgent({ id: 'fleet:peer', friendly_name: 'peer', dead: false, human: false })
  const f = { store, clock: Date.now(), emails: [], warnings: [], fetchScript }
  f.start = async () => {
    f.service = createHostedEvents(config(chatLogin), { fleetStore: store, fleetSearchStore: store, studentProject: () => false, environment: { TOK: token }, now: () => f.clock, log: { warn: line => f.warnings.push(line) },
      fetchScript: f.fetchScript, sendEmail: sendEmail === null ? null : async email => { f.emails.push(email); await sendEmail?.() } })
    await f.service.rehydrate()
    f.holders = await f.service.authenticateOwner('Bearer ' + token)
  }
  f.call = async (name, args = {}) => {
    const { binding } = await f.service.resolveRequest(f.holders, null, 'tools/call', { name, arguments: args })
    return (await f.service.toolResult(binding, name, args)).structuredContent
  }
  // Mail arrives as in the real dispatcher: stored, then notified.
  f.mail = async (to, text = 'hi') => {
    const { id } = await store.insertEventRecord({ type: 'chat', from: 'fleet:peer', to, text, timestamp: new Date(f.clock).toISOString(), unread: true }, { notify: false })
    return f.service.notify(to, { sourceEventId: Number(id) })
  }
  f.read = async key => {
    const { messages, fetched_receipt } = await f.call('inbox', { session_key: key })
    await f.call('ack_inbox', { session_key: key, fetched_receipt, event_ids: messages.map(message => message.id) })
  }
  await f.start()
  f.chat = await f.call('login')
  f.clock += 10 * MINUTE
  return f
}

test('a message sends one email that names the agent and nothing else, and no second until it is read', async t => {
  const f = await setup(t), { recipient_id: id, name, session_key: key } = f.chat
  assert.equal(await f.service.hasRoute(id), true)
  const first = await Promise.all([f.mail(id, 'the secret plan'), f.mail(id, 'more')])
  assert.ok(first.every(result => result.ok && result.channel === 'email' && result.delivered === false))
  assert.deepEqual(f.emails.map(({ to, agent }) => ({ to, agent })), [{ to: OWNER, agent: name }])
  f.clock += MINUTE
  assert.equal((await f.mail(id)).status, 'already-emailed')
  await f.service.emailUnread()
  assert.equal(f.emails.length, 1)
  await f.read(key)
  f.clock += 10 * MINUTE
  await f.service.emailUnread()
  assert.equal(f.emails.length, 1, 'nothing unread, nothing sent')
  await f.mail(id)
  assert.equal(f.emails.length, 2, 'new mail after reading sends again')
})

test('unread for two hours: one more by itself, then only for newer mail', async t => {
  const f = await setup(t), id = f.chat.recipient_id
  await f.mail(id)
  f.clock += 2 * HOUR - MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 1)
  f.clock += MINUTE; await f.start(); await f.service.emailUnread()
  assert.equal(f.emails.length, 2, 'also across a restart')
  f.clock += 5 * HOUR; await f.service.emailUnread()
  assert.equal(f.emails.length, 2, 'no third for the same mail')
  await f.mail(id)
  assert.equal(f.emails.length, 3)
})

test('a chat at work is left alone, and emailed once it has stopped', async t => {
  const f = await setup(t), { recipient_id: id, session_key: key } = f.chat
  await f.call('inbox', { session_key: key })
  assert.equal((await f.mail(id)).status, 'chat-at-work')
  f.clock += 4 * MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 0)
  f.clock += 2 * MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 1)
})

test('mail from days ago, mail the chat may not read, and a retired chat send nothing', async t => {
  const f = await setup(t), id = f.chat.recipient_id
  await f.store.insertEventRecord({ type: 'chat', from: 'fleet:peer', to: id, text: 'old', timestamp: new Date(f.clock - 30 * HOUR).toISOString(), unread: true }, { notify: false })
  await f.service.emailUnread()
  assert.equal(f.emails.length, 0)
  const { id: amend } = await f.store.insertEventRecord({ type: 'amend', from: 'fleet:peer', to: id, text: 'x', timestamp: new Date(f.clock).toISOString(), unread: true,
    metadata: { amends: Number((await f.store.insertEventRecord({ type: 'chat', from: 'fleet:peer', to: 'fleet:peer', text: 'before', timestamp: '2026-12-01T00:00:00.000Z' }, { notify: false })).id) } }, { notify: false })
  // The old message above is readable, so read it first: what is left is only the amendment.
  const { messages, fetched_receipt } = await f.call('inbox', { session_key: f.chat.session_key })
  assert.equal(messages.some(message => message.id === Number(amend)), false)
  await f.call('ack_inbox', { session_key: f.chat.session_key, fetched_receipt, event_ids: messages.map(message => message.id) })
  f.clock += 10 * MINUTE
  assert.match((await f.service.notify(id, { sourceEventId: Number(amend) })).reason, /no-mail-this-chat-can-read/)
  await f.mail(id); f.emails.length = 0
  await f.store.markDead(id)
  f.clock += 3 * HOUR; await f.service.emailUnread()
  assert.equal(f.emails.length, 0)
})

test('a refused email is reported, and tried once more two hours later', async t => {
  const f = await setup(t, { sendEmail: async () => { throw new Error('SMTP 550: no') } }), id = f.chat.recipient_id
  const result = await f.mail(id)
  assert.deepEqual([result.ok, result.reason], [false, 'the email was not sent: SMTP 550: no'])
  assert.match(f.warnings[0], /was not sent/)
  assert.equal(f.warnings.join().includes(OWNER), false, 'no address in the log')
  f.clock += HOUR; await f.service.emailUnread()
  assert.equal(f.emails.length, 1)
  f.clock += HOUR; await f.service.emailUnread()
  assert.equal(f.emails.length, 2)
})

test('without an address, nothing changes', async t => {
  const f = await setup(t, { chatLogin: { email: undefined } }), id = f.chat.recipient_id
  assert.equal(await f.service.hasRoute(id), false)
  assert.equal((await f.mail(id)).ok, false)
  await f.service.emailUnread()
  assert.equal(f.emails.length, 0)
})

test('the address is one plain address, and needs an account to send from', () => {
  for (const email of ['', 'a', 'a@b.c, d@e.f', 'a@b.c\nBcc: d@e.f', '<a@b.c>', 5]) assert.throws(() => validateHostedEventsConfig(config({ email })), /one plain address/)
  const email = { account: 'agents@example.com', transport: { kind: 'smtp', host: 'smtp.example.com', port: 465, secure: true, username: 'agents@example.com', passwordEnv: 'TLDA_EMAIL_PASSWORD' } }
  assert.doesNotThrow(() => validateServerConfigTopLevel({ email, hostedEvents: config() }))
  assert.throws(() => validateServerConfigTopLevel({ hostedEvents: config() }), /needs the server's "email" account/)
  assert.throws(() => validateServerConfigTopLevel({ email: { ...email, replyDomain: 'example.com' } }), /replySecretEnv/)
})

test('the email itself: the agent in the subject, no message text, no way to add a header', async () => {
  const sent = []
  await createEmailNoticeSender({ account: 'agents@example.com', transport: { send: async mail => { sent.push(mail) } } })({ to: OWNER, agent: 'chat-a\r\nBcc: x@example.com' })
  const [head, body] = sent[0].raw.split('\r\n\r\n')
  assert.equal(body, 'You have mail in tlda.')
  assert.deepEqual(head.split('\r\n').map(line => line.split(':')[0]), ['From', 'To', 'Subject', 'Date', 'Message-ID', 'MIME-Version', 'Content-Type'])
  assert.match(head, /^Subject: \[tlda\] chat-a Bcc: x@example\.com$/m)
  assert.deepEqual([sent[0].envelopeFrom, sent[0].to], ['agents@example.com', OWNER])
})

test('the day\'s emails are shared by all the connector\'s chats, and the receipt says when they are used', async t => {
  const f = await setup(t, { chatLogin: { emailsPerDay: 2 } }), ids = [f.chat.recipient_id]
  for (let i = 0; i < 2; i++) ids.push((await f.call('login')).recipient_id)
  f.clock += 10 * MINUTE
  const results = await Promise.all(ids.map(id => f.mail(id)))
  assert.deepEqual(results.map(result => result.ok), [true, true, false])
  assert.match(results[2].reason, new RegExp(`all 2 emails for this day are used; the next one can go at ${new Date(f.clock + 24 * HOUR).toISOString()}`))
  await f.read(f.chat.session_key) // reading does not give an email back
  await f.service.emailUnread()
  assert.equal(f.emails.length, 2)
  f.clock += 24 * HOUR + MINUTE
  await f.mail(ids[2])
  assert.equal(f.emails.length, 3)
})

const SCRIPT = 'https://script.example.com/macros/s/private-part/exec'
const scriptFile = (text = SCRIPT + '\n', mode = 0o600) => { const file = join(root, randomBytes(4).toString('hex')); writeFileSync(file, text); chmodSync(file, mode); return file }
test('the owner\'s own script sends it: once, without the prefix, and without naming its address anywhere', async t => {
  const calls = []
  const fetchScript = async (url, options) => {
    calls.push([String(url), options.method, options.body])
    return options.method === 'POST' ? new Response(null, { status: 302, headers: { location: 'https://answers.example.com/x' } }) : new Response('sent\n')
  }
  const f = await setup(t, { chatLogin: { email: undefined, emailScriptFile: scriptFile() }, sendEmail: null, fetchScript }), id = f.chat.recipient_id
  assert.equal(await f.service.hasRoute(id), true)
  assert.equal((await f.mail(id, 'the secret plan')).status, 'sent')
  assert.deepEqual(calls, [[SCRIPT, 'POST', JSON.stringify({ subject: f.chat.name, text: 'You have mail in tlda.' })], ['https://answers.example.com/x', undefined, undefined]])
})

test('a script that does not confirm, and a file others can read, are failures that do not show the address', async () => {
  const wrong = [
    [scriptFile(), async () => new Response('no', { status: 200 }), /did not confirm the email \(HTTP 200\)/],
    [scriptFile(), async () => { throw new TypeError(`fetch failed: ${SCRIPT}`) }, /did not answer/],
    [scriptFile(), async () => new Response(null, { status: 302, headers: { location: 'http://plain.example.com/' } }), /did not answer/],
    ...[scriptFile(SCRIPT, 0o644), scriptFile('http://script.example.com/'), scriptFile(''), join(root, 'missing')].map(file => [file, async () => assert.fail('nothing is sent'), /missing, or not one https address/]),
  ]
  for (const [file, get, expected] of wrong) await assert.rejects(sendByScript({ file, agent: 'a', get }), error => expected.test(error.message) && !`${error.stack}${error.cause}`.includes('private-part'))
})

test('the script\'s setting takes a path, never the address, and excludes the other way', () => {
  const only = extra => config({ email: undefined, ...extra })
  assert.doesNotThrow(() => validateHostedEventsConfig(only({ emailScriptFile: '/etc/x', emailsPerDay: 30 })))
  assert.doesNotThrow(() => validateServerConfigTopLevel({ hostedEvents: only({ emailScriptFile: '/etc/x' }) }))
  for (const bad of [{ emailScriptFile: SCRIPT }, { emailScriptFile: '/etc/x', email: OWNER }, { emailsPerDay: 5 }, { emailScriptFile: '/etc/x', emailsPerDay: 61 }]) assert.throws(() => validateHostedEventsConfig(only(bad)))
})

test('each email counts from its own time, and mail that waits for room is not forgotten', async t => {
  const f = await setup(t, { chatLogin: { emailsPerDay: 2 } }), first = f.chat.recipient_id, second = (await f.call('login')).recipient_id
  f.clock += 10 * MINUTE
  await f.mail(first)
  f.clock += 2 * HOUR; await f.service.emailUnread() // the second about the same mail
  assert.equal(f.emails.length, 2)
  f.clock += 21 * HOUR
  assert.equal((await f.mail(second)).status, 'daily-limit')
  f.clock += 50 * MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 2)
  f.clock += 11 * MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 3, 'the first has left the day, the second has not')
})

test('mail kept waiting for more than a day still gets its email, before anybody gets a second', async t => {
  const f = await setup(t, { chatLogin: { emailsPerDay: 1 } }), chats = [f.chat, await f.call('login'), await f.call('login')]
  f.clock += 10 * MINUTE
  for (const chat of chats) await f.mail(chat.recipient_id)
  for (let hours = 0; hours < 50; hours++) { f.clock += HOUR; await f.service.emailUnread() }
  assert.deepEqual(f.emails.map(email => email.agent), chats.map(chat => chat.name), 'one a day, each to somebody new')
  for (let hours = 0; hours < 24; hours++) { f.clock += HOUR; await f.service.emailUnread() }
  assert.equal(f.emails.length, 4, 'then the first reminder')
})

test('retiring a chat does not give its emails back, also after a restart', async t => {
  const f = await setup(t, { chatLogin: { emailsPerDay: 1 } }), other = await f.call('login')
  f.clock += 10 * MINUTE
  await f.mail(f.chat.recipient_id)
  assert.equal(f.emails.length, 1)
  await f.store.markDead(f.chat.recipient_id)
  await f.start()
  f.clock += HOUR
  assert.equal((await f.mail(other.recipient_id)).status, 'daily-limit')
  f.clock += 23 * HOUR; await f.service.emailUnread()
  assert.equal(f.emails.length, 2)
})

test('a chat that took its mail is writing until it acknowledges it, however quiet, also after a restart', async t => {
  const f = await setup(t), { recipient_id: id, session_key: key } = f.chat
  await f.mail(id)
  const { messages, fetched_receipt } = await f.call('inbox', { session_key: key })
  await f.start()
  f.clock += 40 * MINUTE
  assert.equal((await f.mail(id, 'one more')).status, 'chat-at-work')
  const again = await f.call('inbox', { session_key: key, limit: 1 }) // the restart ended the first receipt
  await f.call('ack_inbox', { session_key: key, fetched_receipt: again.fetched_receipt, event_ids: messages.map(message => message.id) })
  assert.equal(f.emails.length, 1); assert.ok(fetched_receipt)
  f.clock += 6 * MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 2, 'acknowledged, and the newer message is still there')
})

test('a run that died with its mail is given up after an hour and a half', async t => {
  const f = await setup(t), { recipient_id: id, session_key: key } = f.chat
  await f.mail(id); await f.call('inbox', { session_key: key })
  f.clock += 89 * MINUTE; assert.equal((await f.mail(id)).status, 'chat-at-work')
  f.clock += 2 * MINUTE; assert.equal((await f.mail(id)).status, 'already-emailed')
  f.clock += 30 * MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 2, 'two hours after the first')
})

test('mail can be acknowledged after an hour and a half of writing, and not with a receipt older than two', async t => {
  const f = await setup(t), { recipient_id: id, session_key: key } = f.chat
  await f.mail(id)
  const taken = await f.call('inbox', { session_key: key }), args = { session_key: key, fetched_receipt: taken.fetched_receipt, event_ids: taken.messages.map(message => message.id) }
  f.clock += 31 * MINUTE + 2 * HOUR
  await assert.rejects(f.call('ack_inbox', args), /Call inbox again/)
  f.clock -= HOUR
  assert.deepEqual((await f.call('ack_inbox', args)).event_ids, args.event_ids)
})

test('acknowledging a part, or nothing, leaves it writing about the rest', async t => {
  const f = await setup(t), { recipient_id: id, session_key: key } = f.chat
  await f.mail(id, 'a'); await f.mail(id, 'b')
  const { messages: [a, b], fetched_receipt } = await f.call('inbox', { session_key: key })
  const ack = event_ids => f.call('ack_inbox', { session_key: key, fetched_receipt, event_ids })
  await f.call('inbox', { session_key: key, limit: 1 }) // a smaller look forgets nothing
  await ack([a.id]); await ack([])
  f.clock += 28 * MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 1)
  await ack([b.id]); await f.mail(id, 'c')
  f.clock += 6 * MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 2)
})

test('fetching and acknowledging at the same time loses neither', async t => {
  const f = await setup(t), { recipient_id: id, session_key: key } = f.chat
  await f.mail(id, 'a')
  const { messages: [a], fetched_receipt } = await f.call('inbox', { session_key: key })
  // Hold the acknowledgment in the middle, where it looks which mail is left.
  const isUnreadPending = f.store.isUnreadPending.bind(f.store)
  let go; const held = new Promise(done => { go = done })
  f.store.isUnreadPending = async (...args) => { const answer = await isUnreadPending(...args); await held; return answer }
  const ack = f.call('ack_inbox', { session_key: key, fetched_receipt, event_ids: [a.id] })
  await new Promise(done => setTimeout(done, 100))
  f.store.isUnreadPending = isUnreadPending
  await f.store.insertEventRecord({ type: 'chat', from: 'fleet:peer', to: id, text: 'b', timestamp: new Date(f.clock).toISOString(), unread: true }, { notify: false })
  const fetch = f.call('inbox', { session_key: key })
  await new Promise(done => setTimeout(done, 100))
  go(); await Promise.all([ack, fetch])
  f.clock += 28 * MINUTE; await f.service.emailUnread()
  assert.equal(f.emails.length, 1, 'still writing about b')
})

test('mail acknowledged while it is being fetched again is not taken back', async t => {
  const f = await setup(t), { recipient_id: id, session_key: key } = f.chat
  await f.mail(id, 'a')
  const { messages: [a], fetched_receipt } = await f.call('inbox', { session_key: key })
  const read = f.store.getInboxDeliveriesLimited.bind(f.store)
  let go, selected; const held = new Promise(done => { go = done }), hasA = new Promise(done => { selected = done })
  // Only the second fetch waits: the acknowledgment looks at the inbox too.
  f.store.getInboxDeliveriesLimited = async (...args) => { f.store.getInboxDeliveriesLimited = read; const rows = await read(...args); selected(rows.length); await held; return rows }
  const again = f.call('inbox', { session_key: key })
  assert.equal(await hasA, 1)
  await f.call('ack_inbox', { session_key: key, fetched_receipt, event_ids: [a.id] })
  go(); await again
  f.clock += 6 * MINUTE
  assert.equal((await f.mail(id, 'b')).status, 'sent')
})

test('an agent started from tlda: its row says where it is, from its first email to a stop', async t => {
  const f = await setup(t)
  assert.deepEqual(f.service.webChats(), ['gemini-web'])
  const { agent_id: id } = await f.service.startWebChat({ model: 'gemini-web', name: 'reader', launchedBy: 'fleet:peer' })
  const line = async () => webChatLine(await f.store.getAgent(id), f.clock)
  const row = await f.store.getAgent(id)
  assert.equal(row.friendly_name, 'reader'); assert.equal(row.metadata.model, 'gemini-web')
  assert.equal(await line(), 'Your first message starts it'); assert.equal(f.emails.length, 0)
  await f.mail(id)
  assert.equal(f.emails[0].agent, 'reader')
  assert.equal(await line(), 'Starting, takes about ten minutes')
  f.clock += 11 * MINUTE
  assert.match(await line(), /^Emailed at \d+:\d\d [AP]M, hasn't logged in\. Gemini may be asking you for permission$/)
  f.clock += 2 * HOUR; await f.service.emailUnread()
  assert.match(await line(), /^Emailed at \S+ [AP]M and \S+ [AP]M, hasn't logged in\./)
  const { session_key: key } = await f.call('reattach', { agent: 'reader' })
  assert.equal(await line(), null)
  assert.ok((await f.store.getAgent(id)).metadata.web_chat.first_login_at)
  const { messages, fetched_receipt } = await f.call('inbox', { session_key: key })
  f.clock += 9 * MINUTE; assert.equal(await line(), null)
  f.clock += 2 * MINUTE; assert.match(await line(), /^Nothing since .*isn't marked done\. Gemini may be asking/)
  await f.call('ack_inbox', { session_key: key, fetched_receipt, event_ids: messages.map(message => message.id) })
  f.clock += HOUR; assert.equal(await line(), null)
  await f.mail(id)
  assert.match(await line(), /^Emailed at \S+ [AP]M$/)
  f.clock += 11 * MINUTE; assert.match(await line(), /hasn't logged in since\./)
})

test('the day\'s emails used up shows on the row, and starting one needs a connector with an email', async t => {
  const f = await setup(t, { chatLogin: { emailsPerDay: 1 } })
  const a = await f.service.startWebChat({ model: 'gemini-web', name: 'a', launchedBy: 'fleet:peer' }), b = await f.service.startWebChat({ model: 'gemini-web', name: 'b', launchedBy: 'fleet:peer' })
  await f.mail(a.agent_id)
  assert.equal((await f.mail(b.agent_id)).status, 'daily-limit')
  assert.match(webChatLine(await f.store.getAgent(b.agent_id), f.clock), /^All of today's emails are used\. The next can go at /)
  const off = await setup(t, { chatLogin: { email: undefined } })
  assert.deepEqual(off.service.webChats(), [])
  await assert.rejects(off.service.startWebChat({ model: 'gemini-web', name: 'x' }), /^Error: refused: no connector here can start gemini-web/)
  const full = await setup(t, { chatLogin: { maxAgents: 1 } })
  await assert.rejects(full.service.startWebChat({ model: 'gemini-web', name: 'x' }), /refused: 1 of these chats/)
})

test('a run that takes an agent over gets its open tasks and the last messages with whoever waits', async t => {
  const f = await setup(t), { agent_id: id } = await f.service.startWebChat({ model: 'gemini-web', name: 'reader', launchedBy: 'fleet:peer' })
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
