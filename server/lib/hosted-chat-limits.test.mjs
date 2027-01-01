import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClassroomStore } from './classroom-store.mjs'
import { attachmentWithheld, loadExcludedAgents, paperFileForChat, studentProjects, withheldFromOutsideChat } from './hosted-chat-limits.mjs'
import { createHostedDocuments } from './hosted-documents.mjs'
import { createHostedEvents } from './hosted-events.mjs'
import { createHostedFleetReader } from './hosted-fleet-reader.mjs'
import { FleetStore } from './fleet-store.mjs'
import { sha256Buffer } from '../../shared/inbox-reference-materialization.mjs'

const HAND_IN = 'submission-week1-course:somebody', OLD = 'older-hand-in', agent = 'fleet:worker'
const studentProject = studentProjects({ submissionDocumentOwner: name => name === OLD ? { studentId: 's' } : null })
const LISTED = ['book', 'course-book'], UNKNOWN = 'reading-2026'
const chat = { recipientId: 'fleet:chat', chatSession: 'x', documentRead: true, fleetRead: true, chatProjects: LISTED, chatMessages: 'all' }, other = { ...chat, chatSession: undefined, chatProjects: undefined, chatMessages: undefined }
const active = { active: async () => true }

test('a hand-in is known by its record or its prefix, however it is written', () => {
  for (const name of [HAND_IN, HAND_IN.toUpperCase(), OLD, 'classroom-drafts']) assert.equal(studentProject(name), true, name)
  for (const name of ['week1', 'my-submission-plan', 'journal-submission']) assert.equal(studentProject(name), false, name)
})

test('no document tool gives a chat a student\'s work, or a project it cannot place', async () => {
  const listed = ['book', 'course-book', UNKNOWN, HAND_IN, OLD], shapes = [
    { typeName: 'shape', type: 'text', id: 'shape:a', props: { text: 'mine' } },
    { typeName: 'shape', type: 'text', id: 'shape:b', props: { text: 'theirs' }, meta: { onEmbedded: { project: HAND_IN } } },
    { typeName: 'shape', type: 'text', id: 'shape:c', props: { text: 'theirs' }, meta: { sourceAnchor: { project: OLD } } },
  ]
  const asked = []
  const serverFetch = async url => { asked.push(url); return url === '/api/projects' ? { projects: listed.map(name => ({ name })) } : url.endsWith('/shapes') ? shapes : { files: [], pageInfo: [] } }
  const make = extra => createHostedDocuments({ serverUrl: 'https://app.example', configDir: '/nowhere', environment: 'unit', uploadsDir: '/nowhere', serverFetch, sendChat: async () => {}, ...extra })
  const documents = make({ studentProject, courseProject: name => name === 'course-book' })
  assert.deepEqual((await documents.tool(chat, 'documents', {}, active)).projects.map(row => row.project), ['book', 'course-book'])
  assert.deepEqual((await documents.tool(other, 'documents', {}, active)).projects.map(row => row.project), listed)
  assert.equal((await documents.tool(chat, 'documents', { query: 'submission' }, active)).total, 0)
  for (const project of [UNKNOWN, 'Book', ' book', HAND_IN, OLD, HAND_IN.toUpperCase(), 'not-listed']) {
    asked.length = 0
    for (const [name, args] of [['documents', {}], ['ref', { file: 'a.qmd' }], ['ref', { file: 'a.qmd', version: 'abcdef0' }], ['document_search', { query: 'xx' }], ['view', {}], ['view', { outline: true }], ['view', { overview: true }], ['annotations', {}]]) {
      await assert.rejects(documents.tool(chat, name, { project, ...args }, active), /that a chat may read/, `${name} ${project}`)
    }
    assert.ok(asked.every(url => url === '/api/projects'), 'nothing of the project was asked for')
  }
  assert.deepEqual((await documents.tool(chat, 'annotations', { project: 'book' }, active)).annotations.map(row => row.text), ['mine'])
  assert.equal((await documents.tool(other, 'annotations', { project: 'book' }, active)).annotations.length, 3)
  for (const [name, args] of [['annotations', {}], ['view', { annotations: true }], ['view', { annotations: ['pen'] }]]) await assert.rejects(documents.tool(chat, name, { project: 'course-book', ...args }, active), /students write there/)
  await assert.rejects(make({ studentProject }).tool(chat, 'annotations', { project: 'book' }, active), /students write there/)
  assert.equal((await documents.tool(other, 'annotations', { project: 'course-book' }, active)).annotations.length, 3)
  for (const broken of [make({}), make({ studentProject: () => { throw new Error('store closed') } })]) {
    await assert.rejects(broken.tool(chat, 'documents', {}, active))
    await assert.rejects(broken.tool(chat, 'ref', { project: 'book', file: 'a.qmd' }, active))
  }
})

test('a chat reads only the projects on its list, and none without one', async () => {
  const listed = ['book', UNKNOWN, HAND_IN], serverFetch = async url => url === '/api/projects' ? { projects: listed.map(name => ({ name })) } : { files: [], pageInfo: [] }
  const documents = createHostedDocuments({ serverUrl: 'https://app.example', configDir: '/nowhere', environment: 'unit', uploadsDir: '/nowhere', serverFetch, sendChat: async () => {}, studentProject, courseProject: () => false })
  const names = async binding => (await documents.tool(binding, 'documents', {}, active)).projects.map(row => row.project)
  assert.deepEqual(await names({ ...chat, chatProjects: ['book'] }), ['book'])
  assert.deepEqual(await names({ ...chat, chatProjects: ['book', HAND_IN] }), ['book'], 'the list cannot let a hand-in through')
  for (const chatProjects of [undefined, [], 'book']) {
    assert.deepEqual(await names({ ...chat, chatProjects }), [])
    await assert.rejects(documents.tool({ ...chat, chatProjects }, 'ref', { project: 'book', file: 'main.tex' }, active), /that a chat may read/)
  }
})

test('inside a project a chat gets the paper and not the working notes', async () => {
  const roots = [{ path: 'NOTES.md' }, { path: 'main.tex' }, { path: 'reviews/one.md' }, { path: 'talk.qmd' }], plain = ['README.md', { path: 'talk.qmd' }, '1795495166057-aside.md']
  for (const file of ['main.tex', './main.tex', 'sections/one.tex', 'refs.bib', 'figures/a.svg', 'main.pdf', 'checks/Main.lean', 'coverage.pdf', 'studentized-inference.tex', 'response-surface.tex']) assert.equal(paperFileForChat(file, roots), true, file)
  // A note declared as a document beside a TeX paper is still a note.
  for (const file of ['NOTES.md', 'NOTES.html', 'talk.qmd', 'reviews/one.md', 'INTENTION.md', 'plan.html', 'data.csv', 'scratch/old.tex', 'a/Scratch/b.pdf', 'history/v1.tex', 'handover/x.tex', 'notes/x.tex', 'drafts/x.tex', 'audit/x.tex', 'letter.tex', 'response-letter.tex', 'referee-1.pdf', 'referees_two.tex', 'rebuttal.pdf', '.private/x.tex', 'scratch\\old.tex', '1795495166057-x.pdf', '', undefined]) assert.equal(paperFileForChat(file, roots), false, String(file))
  for (const file of ['README.md', 'README.html', 'talk.qmd', 'talk.html']) assert.equal(paperFileForChat(file, plain), true, file)
  for (const file of ['1795495166057-aside.md', 'other.md', 'other.html']) assert.equal(paperFileForChat(file, plain), false, file)

  const asked = [], accepted = { sourceRevision: 'a'.repeat(40), files: ['main.tex', 'one.tex', 'NOTES.md', 'scratch/old.tex'] }
  const project = { name: 'book', sourceRevision: 'a'.repeat(40), documentRoots: roots, pageInfo: [{ file: 'main-page-1.svg', source: 'main.tex' }, { file: 'NOTES.html', source: { file: 'NOTES.md' } }] }
  const make = info => createHostedDocuments({ serverUrl: 'https://app.example', configDir: '/nowhere', environment: 'unit', uploadsDir: '/nowhere', sendChat: async () => {}, studentProject, courseProject: () => false,
    serverFetch: async url => { asked.push(url); return structuredClone(url === '/api/projects' ? { projects: [{ name: 'book' }] } : url.endsWith('/source-files') ? accepted : url.startsWith('/docs/') ? '<h1>Private</h1>' : info) } })
  const documents = make(project)
  assert.deepEqual((await documents.tool(chat, 'documents', { project: 'book' }, active)).documents.map(row => row.file), ['main.tex', 'one.tex', 'main-page-1.svg'])
  assert.equal((await documents.tool(other, 'documents', { project: 'book' }, active)).total, 6)
  for (const file of ['NOTES.md', 'scratch/old.tex', 'tlda-file:NOTES.md', 'tlda-paper:scratch/old.tex']) {
    for (const [name, args] of [['ref', {}], ['ref', { version: 'abcdef0' }], ['document_search', { query: 'xx' }], ['view', {}], ['view', { outline: true }]]) {
      asked.length = 0
      await assert.rejects(documents.tool(chat, name, { project: 'book', file, ...args }, active), /not part of it/, `${name} ${file}`)
      assert.equal(asked.some(url => /source|file|docs/i.test(url)), false)
    }
  }
  // Nobody named a file, and the only page there is is the note. The page list
  // leaves it out, and a request for it is refused even when one doesn't.
  const page = { file: 'NOTES.html', source: { file: 'NOTES.md' }, headings: [] }
  const onlyNote = make({ ...project, pages: 1, buildStatus: 'success', pageInfo: [page] })
  for (const [binding, reaches] of [[chat, false], [other, true]]) {
    asked.length = 0
    const said = await onlyNote.tool({ ...binding, key: `k${reaches}` }, 'view', { project: 'book', lines: '1-5' }, active).catch(error => ({ error: error.message }))
    for (let i = 0; i < 40 && !asked.some(url => /NOTES/.test(url)); i++) await new Promise(done => setTimeout(done, 25))
    assert.equal(asked.some(url => /NOTES/.test(url)), reaches, JSON.stringify(said).slice(0, 300))
  }
})

test('a chat reads messages, but not what agents ran or a finished view of a student\'s work', async () => {
  const view = project => ({ type: 'mailbox_complete', mailbox_kind: 'document-view', detail: { project } })
  const events = [
    { id: 1, type: 'chat', text: `about ${HAND_IN}`, metadata: {} }, { id: 2, type: 'activity', text: 'ran a command', metadata: { tool: 'Bash' } },
    { id: 3, type: 'chat', text: 'a view', metadata: view(HAND_IN) }, { id: 4, type: 'chat', text: 'a view', metadata: JSON.stringify(view(OLD)) }, { id: 5, type: 'chat', text: 'a view', metadata: view('book') },
  ].map(event => ({ timestamp: '2026-01-01T00:00:00Z', from: agent, recipients: [], ...event }))
  let types
  const worker = { getFleetEventsPage: async options => { types = options.types; return events.filter(event => options.types.includes(event.type)).toReversed() }, searchAll: async () => events.map(event => ({ source: 'fleet', from: agent, id: event.id, type: event.type, text: event.text })) }
  const fleetStore = { getEventById: async id => events.find(event => event.id === id), getAgent: async () => ({}), getTask: async () => ({}) }
  const reader = createHostedFleetReader({ fleetStore, fleetSearchStore: worker, studentProject })
  for (const scope of [{ agent_id: agent }, { task_id: 't' }]) {
    assert.deepEqual((await reader.tool(chat, 'thread', scope)).messages.map(row => row.id), [1, 5])
    assert.equal(types.includes('activity'), false)
    assert.equal((await reader.tool(other, 'thread', scope)).messages.length, 5)
  }
  await assert.rejects(reader.tool(chat, 'thread', { agent_id: agent, types: ['activity'] }), /what agents ran/)
  for (const id of [2, 3, 4]) { await assert.rejects(reader.tool(chat, 'thread', { message_id: id }), /not readable from a chat/); assert.ok(await reader.tool(other, 'thread', { message_id: id })) }
  for (const id of [1, 5]) assert.ok((await reader.tool(chat, 'thread', { message_id: id })).event)
  assert.deepEqual((await reader.tool(chat, 'search', { query: 'view', agent_id: agent })).results.map(row => row.id), [1, 5])
  await assert.rejects(createHostedFleetReader({ fleetStore, fleetSearchStore: worker }).tool(chat, 'thread', { agent_id: agent }), /cannot tell/)
})

test('files are withheld when their message names a student\'s work anywhere', () => {
  const file = url => ({ type: 'chat', text: 'see this', metadata: { inline_attachments: [{ id: 0, url }] } })
  for (const url of [`/docs/${encodeURIComponent(HAND_IN)}/page.html`, `https://app.example/api/projects/${OLD}/x.png`]) assert.equal(attachmentWithheld(file(url), studentProject, chat), true, url)
  assert.equal(attachmentWithheld({ type: 'chat', metadata: { context: { project: HAND_IN } } }, studentProject, chat), true)
  for (const text of [`**${HAND_IN}**`, `(${HAND_IN})`, `[${HAND_IN}]`, `\`${HAND_IN}\``, `doc-${HAND_IN}`, 'book::student::course:somebody', 'book%3A%3Astudent%3A%3Asomebody', 'Submission-1', 'classroom-drafts/x', `see ${OLD} there`]) assert.equal(attachmentWithheld({ type: 'chat', text, metadata: {} }, studentProject, chat), true, text)
  assert.equal(attachmentWithheld({ type: 'activity', metadata: {} }, studentProject, chat), true)
  assert.equal(attachmentWithheld(file('/api/file?path=/uploads/plan.pdf'), studentProject, chat), false)
  for (const url of [`/docs/${UNKNOWN}/page.html`, `https://app.example/api/projects/${UNKNOWN}/x.png`, `/?project=${UNKNOWN}&page=2`]) assert.equal(attachmentWithheld(file(url), studentProject, chat), true, url)
  assert.equal(attachmentWithheld({ type: 'chat', metadata: { context: { project: UNKNOWN } } }, studentProject, chat), true)
  for (const url of ['/docs/book/page.html', '/?project=book']) assert.equal(attachmentWithheld(file(url), studentProject, chat), false, url)
  const seen = detail => ({ type: 'chat', metadata: { type: 'mailbox_complete', mailbox_kind: 'document-view', detail } })
  for (const detail of [{ project: UNKNOWN }, {}, undefined]) assert.equal(withheldFromOutsideChat(seen(detail), studentProject, chat), true)
  assert.equal(withheldFromOutsideChat(seen({ project: 'book' }), studentProject, chat), false)
  assert.equal(withheldFromOutsideChat(file(`/docs/${HAND_IN}/x`), studentProject), false, 'the message itself stays readable')
})

test('the real Classroom store knows a course\'s documents, whichever way an assignment uses them', t => {
  const store = new ClassroomStore(':memory:')
  t.after(() => store.db.close())
  store.db.prepare('PRAGMA foreign_keys = OFF').run()
  for (const key of ['solutionsDocKey', 'templateDocKey', 'sourceDocKey', 'handoutDocKey']) store.upsertAssignment({ id: key, courseId: 'c', title: 't', dueAt: '2026-01-01T00:00:00Z', [key]: `by-${key}` })
  for (const key of ['solutionsDocKey', 'templateDocKey', 'sourceDocKey', 'handoutDocKey']) assert.equal(store.isCourseDoc(`by-${key}`), true, key)
  assert.equal(store.isCourseDoc('my-paper'), false)
  assert.equal(studentProjects(store)('my-paper'), false)
})

test('chatMessages omitted fails closed; "all" preserves Claude; "own" isolates conversations and blocks sending to excluded, class, and newer agents', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-chat-messages-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const uploadsDir = join(dir, 'uploads')
  const filePath = join(uploadsDir, 'note.txt')
  const fileBytes = Buffer.from('clean lean lemma')
  const excludedFile = join(dir, 'excluded-agents.txt')
  const brokenEmpty = join(dir, 'empty.txt')
  const brokenMalformed = join(dir, 'malformed.txt')
  const brokenWorld = join(dir, 'world.txt')
  const brokenLink = join(dir, 'link.txt')
  writeFileSync(excludedFile, '# class and opted-out agents\nfleet:excluded-by-name\n', { mode: 0o600 })
  const listTime = new Date('2026-12-30T12:00:00.000Z')
  utimesSync(excludedFile, listTime, listTime)
  writeFileSync(brokenEmpty, '# only comments\n', { mode: 0o600 })
  writeFileSync(brokenMalformed, 'not-a-fleet-id\n', { mode: 0o600 })
  writeFileSync(brokenWorld, 'fleet:excluded-by-name\n', { mode: 0o644 })
  chmodSync(brokenWorld, 0o644)
  symlinkSync(excludedFile, brokenLink)

  for (const bad of [join(dir, 'missing.txt'), brokenEmpty, brokenMalformed, brokenWorld, brokenLink, 'relative.txt']) {
    assert.throws(() => loadExcludedAgents(bad), /./, bad)
  }

  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(() => store.close())
  const { mkdirSync } = await import('node:fs')
  mkdirSync(uploadsDir)
  writeFileSync(filePath, fileBytes)
  const att = () => ({ id: 0, type: 'file', name: 'note.txt', url: `/api/file?path=${encodeURIComponent(filePath)}`, mimeType: 'text/plain', size: fileBytes.length, sha256: sha256Buffer(fileBytes) })

  const beforeList = '2026-12-29T12:00:00.000Z'
  const afterList = '2026-12-31T12:00:00.000Z'
  store.upsertAgent({ id: 'fleet:lean-prover', friendly_name: 'lean-prover', labels: ['lean'], registered_at: beforeList, dead: false, human: false })
  store.upsertAgent({ id: 'fleet:other-worker', friendly_name: 'other-worker', labels: ['lean'], registered_at: beforeList, dead: false, human: false })
  store.upsertAgent({ id: 'fleet:excluded-by-name', friendly_name: 'excluded-by-name', labels: ['lean'], registered_at: beforeList, dead: false, human: false })
  store.upsertAgent({ id: 'fleet:class-grader', friendly_name: 'class-grader', labels: ['grading', HAND_IN], registered_at: beforeList, dead: false, human: false, metadata: { project: HAND_IN } })
  store.upsertAgent({ id: 'fleet:old-handin-bot', friendly_name: 'old-handin-bot', labels: [], registered_at: beforeList, dead: false, human: false, metadata: { project: OLD } })
  store.upsertAgent({ id: 'fleet:newer-agent', friendly_name: 'newer-agent', labels: ['lean'], registered_at: afterList, dead: false, human: false })
  store.upsertAgent({ id: 'fleet:no-reg-agent', friendly_name: 'no-reg-agent', labels: ['lean'], dead: false, human: false })

  const tokNone = 'a'.repeat(64), tokAll = 'b'.repeat(64), tokOwn = 'c'.repeat(64), tokOwn2 = 'd'.repeat(64)
  const sent = []
  const config = {
    namespace: 'msg-policy-test',
    callbackOrigins: [],
    bindings: [
      { recipientId: 'fleet:none-connector', hostedThreadId: 'none-chat', tokenEnv: 'TOK_NONE', initializeClient: true, chatLogin: {}, chatProjects: LISTED, fleetRead: true, fleetChat: { mode: 'local' } },
      { recipientId: 'fleet:all-connector', hostedThreadId: 'all-chat', tokenEnv: 'TOK_ALL', initializeClient: true, chatLogin: {}, chatProjects: LISTED, chatMessages: 'all', fleetRead: true, fleetChat: { mode: 'local' } },
      { recipientId: 'fleet:own-connector', hostedThreadId: 'own-chat', tokenEnv: 'TOK_OWN', initializeClient: true, chatLogin: {}, chatProjects: LISTED, chatMessages: 'own', chatExcludedAgentsFile: excludedFile, fleetRead: true, fleetChat: { mode: 'local' } },
      { recipientId: 'fleet:own-connector-2', hostedThreadId: 'own-chat-2', tokenEnv: 'TOK_OWN2', initializeClient: true, chatLogin: {}, chatProjects: LISTED, chatMessages: 'own', chatExcludedAgentsFile: excludedFile, fleetRead: true, fleetChat: { mode: 'local' } },
    ],
  }
  const searchWorker = {
    getFleetEventsPage: async options => store.getFleetEventsPage(options),
    searchAll: async (query, opts) => store.getFleetEventsPage({ agent: opts.agent, limit: opts.limit }).map(e => ({ source: 'fleet', id: e.id, type: e.type, timestamp: e.timestamp, from: e.from, recipients: e.recipients, text: e.text })),
  }
  const service = createHostedEvents(config, {
    fleetStore: store,
    fleetSearchStore: searchWorker,
    studentProject,
    environment: { TOK_NONE: tokNone, TOK_ALL: tokAll, TOK_OWN: tokOwn, TOK_OWN2: tokOwn2 },
    attachmentFiles: { uploadsDir, serverOrigins: ['https://app.example'] },
    sendChat: async (payload, opts) => {
      if (opts?.authorizeRecipients) {
        const recipients = payload.to ? store.resolveChatRecipients((await import('../../shared/fleet-labels.mjs')).parseFilter(payload.to), { from: payload.from, filter: payload.to }) : []
        if (recipients.length) await opts.authorizeRecipients(recipients)
      }
      sent.push(payload)
      return { ok: true }
    },
  })
  const loginAs = async (tok, name) => {
    const holders = await service.authenticateOwner(`Bearer ${tok}`)
    const res = await service.toolResult(holders[0], 'login', { name })
    const resolved = await service.resolveRequest(holders, null, 'tools/call', { name: 'hosted_binding', arguments: { session_key: res.structuredContent.session_key } })
    return { loginBinding: holders[0], sessionBinding: resolved.binding, login: res.structuredContent }
  }
  const noneChat = await loginAs(tokNone, 'none-a')
  const allChat = await loginAs(tokAll, 'all-a')
  const ownChatA = await loginAs(tokOwn, 'own-a')
  const ownChatB = await loginAs(tokOwn, 'own-b')
  const otherOwnChat = await loginAs(tokOwn2, 'other-own')

  const add = async rec => {
    const row = await store.insertEventRecord({ timestamp: '2026-12-30T11:00:00.000Z', ...rec }, { notify: false })
    return { ...row, id: Number(row.id) }
  }
  const thirdParty = await add({ type: 'chat', from: 'fleet:lean-prover', to: 'fleet:other-worker', text: 'between two other agents', metadata: { inline_attachments: [att()] } })
  const ownClean = await add({ type: 'chat', from: 'fleet:lean-prover', to: ownChatA.login.recipient_id, text: 'proof ready', unread: true, metadata: { inline_attachments: [att()] } })
  const ownPeerChat = await add({ type: 'chat', from: ownChatB.login.recipient_id, to: 'fleet:lean-prover', text: 'second chat of same connector' })
  const otherConnectorMsg = await add({ type: 'chat', from: 'fleet:lean-prover', to: otherOwnChat.login.recipient_id, text: 'belongs to connector 2', metadata: { inline_attachments: [att()] } })
  const unsolicitedExcluded = await add({ type: 'chat', from: 'fleet:excluded-by-name', to: ownChatA.login.recipient_id, text: 'from excluded agent', unread: true, metadata: { inline_attachments: [att()] } })
  const unsolicitedClass = await add({ type: 'chat', from: 'fleet:class-grader', to: ownChatA.login.recipient_id, text: 'from class grader', unread: true })
  const unsolicitedNewer = await add({ type: 'chat', from: 'fleet:newer-agent', to: ownChatA.login.recipient_id, text: 'from newer agent', unread: true })
  const noneInboxMsg = await add({ type: 'chat', from: 'fleet:lean-prover', to: noneChat.login.recipient_id, text: 'should never appear', unread: true, metadata: { inline_attachments: [att()] } })

  // 1. Omitted chatMessages: fails closed everywhere and hides message tools.
  const noneToolNames = service.tools(noneChat.loginBinding).map(t => t.name)
  for (const hidden of ['inbox', 'ack_inbox', 'attachment', 'reply', 'chat', 'roster', 'thread', 'search', 'tasks']) {
    assert.equal(noneToolNames.includes(hidden), false, `omitted chatMessages hides ${hidden}`)
  }
  assert.ok(noneToolNames.includes('login') && noneToolNames.includes('hosted_binding'))
  assert.equal((await service.toolResult(noneChat.loginBinding, 'login', { session_key: noneChat.login.session_key })).structuredContent.unread_count, 0)
  for (const [toolName, args] of [
    ['inbox', {}],
    ['ack_inbox', { fetched_receipt: 'x.y', event_ids: [1] }],
    ['attachment', { event_id: noneInboxMsg.id, attachment_id: 0 }],
    ['reply', { event_id: noneInboxMsg.id, message: 'hi', request_id: 'r1' }],
    ['chat', { to: 'fleet:lean-prover', message: 'hi' }],
    ['roster', {}],
    ['thread', { message_id: noneInboxMsg.id }],
    ['thread', { agent_id: noneChat.login.recipient_id }],
    ['search', { query: 'proof', agent_id: 'fleet:lean-prover' }],
    ['tasks', {}],
  ]) {
    await assert.rejects(service.tool(noneChat.sessionBinding, toolName, args), /not enabled/, `omitted chatMessages refuses ${toolName}`)
  }

  // 2. chatMessages: 'all' preserves full Claude tool set and third-party reads.
  const allToolNames = service.tools(allChat.loginBinding).map(t => t.name).sort()
  assert.deepEqual(allToolNames, ['ack_inbox', 'attachment', 'chat', 'hosted_binding', 'inbox', 'login', 'reattach', 'roster', 'search', 'tasks', 'thread'])
  assert.ok((await service.tool(allChat.sessionBinding, 'thread', { message_id: thirdParty.id })).event)
  assert.ok((await service.tool(allChat.sessionBinding, 'search', { query: 'other', agent_id: 'fleet:lean-prover' })).results.length >= 1)
  assert.ok((await service.tool(allChat.sessionBinding, 'tasks', {})).tasks)

  // 3. chatMessages: 'own' tool list exposes thread (without task_id), not search or tasks.
  const ownToolNames = service.tools(ownChatA.loginBinding).map(t => t.name).sort()
  assert.deepEqual(ownToolNames, ['ack_inbox', 'attachment', 'chat', 'hosted_binding', 'inbox', 'login', 'reattach', 'roster', 'thread'])
  const ownThreadSchema = service.tools(ownChatA.loginBinding).find(t => t.name === 'thread').inputSchema.properties
  assert.equal('task_id' in ownThreadSchema, false)
  assert.equal(ownThreadSchema.types.items.enum.includes('activity'), false)

  // 4. chatMessages: 'own' reads own conversations (including sibling chats of same connector) and refuses third-party / other-connector / blocked-participant events.
  assert.ok((await service.tool(ownChatA.sessionBinding, 'thread', { message_id: ownClean.id })).event)
  assert.ok((await service.tool(ownChatA.sessionBinding, 'thread', { message_id: ownPeerChat.id })).event)
  assert.deepEqual((await service.tool(ownChatA.sessionBinding, 'attachment', { event_id: ownClean.id, attachment_id: 0 })).bytes, fileBytes)
  const ownThreadIds = (await service.tool(ownChatA.sessionBinding, 'thread', { agent_id: ownChatA.login.recipient_id, types: ['chat'] })).messages.map(m => m.id)
  assert.deepEqual(ownThreadIds, [ownClean.id])
  assert.deepEqual((await service.tool(ownChatA.sessionBinding, 'thread', { agent_id: ownChatB.login.recipient_id, types: ['chat'] })).messages.map(m => m.id), [ownPeerChat.id])
  // inbox drops unsolicited messages from excluded/class/newer agents and reports accurate unread_count.
  const ownInbox = await service.tool(ownChatA.sessionBinding, 'inbox', {})
  assert.deepEqual(ownInbox.messages.map(m => m.id), [ownClean.id])
  assert.equal(ownInbox.unread_count, 1)
  assert.equal((await service.toolResult(ownChatA.loginBinding, 'login', { session_key: ownChatA.login.session_key })).structuredContent.unread_count, 1)

  for (const forbidden of [thirdParty, otherConnectorMsg, unsolicitedExcluded, unsolicitedClass, unsolicitedNewer]) {
    await assert.rejects(service.tool(ownChatA.sessionBinding, 'thread', { message_id: forbidden.id }), /not readable from a chat/, `thread(message_id=${forbidden.id})`)
    await assert.rejects(service.tool(ownChatA.sessionBinding, 'chat', { to: 'fleet:lean-prover', message: 'sneaky', reply_to: forbidden.id }), /not readable/, `reply_to=${forbidden.id}`)
  }
  for (const forbidden of [thirdParty, otherConnectorMsg, unsolicitedExcluded]) {
    await assert.rejects(service.tool(ownChatA.sessionBinding, 'attachment', { event_id: forbidden.id, attachment_id: 0 }), /not readable from a chat/, `attachment(${forbidden.id})`)
  }
  await assert.rejects(service.tool(ownChatA.sessionBinding, 'thread', { agent_id: 'fleet:lean-prover' }), /not readable from a chat/)
  await assert.rejects(service.tool(ownChatA.sessionBinding, 'thread', { agent_id: otherOwnChat.login.recipient_id }), /not readable from a chat/)
  await assert.rejects(service.tool(ownChatA.sessionBinding, 'thread', { task_id: 'any-task' }), /not readable from a chat/)
  await assert.rejects(service.tool(ownChatA.sessionBinding, 'search', { query: 'proof', agent_id: ownChatA.login.recipient_id }), /not readable from a chat/)
  await assert.rejects(service.tool(ownChatA.sessionBinding, 'tasks', {}), /not readable from a chat/)

  // 5. Send-block rule: can write to clean older agent and own sibling chat, NEVER to excluded, class/student-project, newer, or missing-registered_at agents (even via name or group filter).
  await service.tool(ownChatA.sessionBinding, 'chat', { to: 'fleet:lean-prover', message: 'prove lemma 3', reply_to: ownClean.id })
  await service.tool(ownChatA.sessionBinding, 'chat', { to: ownChatB.login.recipient_id, message: 'note to sibling chat' })
  assert.equal(sent.length, 2)
  for (const blockedTarget of [
    'fleet:excluded-by-name',
    'excluded-by-name',
    'fleet:class-grader',
    'fleet:old-handin-bot',
    'fleet:lean-prover | fleet:excluded-by-name',
    'lean',
  ]) {
    await assert.rejects(service.tool(ownChatA.sessionBinding, 'chat', { to: blockedTarget, message: 'blocked' }), /^Error: Destination is not reachable from this chat$|^Destination is not reachable from this chat$/, `send to ${blockedTarget}`)
  }
  for (const newerTarget of ['fleet:newer-agent', 'fleet:no-reg-agent']) {
    await assert.rejects(service.tool(ownChatA.sessionBinding, 'chat', { to: newerTarget, message: 'blocked' }), /this agent is newer than the list; ask for it to be renewed/, `newer send to ${newerTarget}`)
  }
  for (const badEvent of [unsolicitedExcluded, unsolicitedClass, unsolicitedNewer]) {
    await assert.rejects(service.tool(ownChatA.sessionBinding, 'reply', { event_id: badEvent.id, message: 'no reply', request_id: 'r-' + badEvent.id }), /not readable|not reachable/, `reply to ${badEvent.id}`)
  }
  assert.equal(sent.length, 2, 'no blocked send reached sendChat')

  // 6. Roster hides excluded, class, newer, and missing-registered_at agents, and exposes only minimal safe columns.
  const roster = await service.tool(ownChatA.sessionBinding, 'roster', {})
  const rosterIds = roster.agents.map(a => a.id)
  assert.ok(rosterIds.includes('fleet:lean-prover'))
  assert.ok(rosterIds.includes('fleet:other-worker'))
  assert.ok(rosterIds.includes(ownChatA.login.recipient_id))
  for (const hiddenId of ['fleet:excluded-by-name', 'fleet:class-grader', 'fleet:old-handin-bot', 'fleet:newer-agent', 'fleet:no-reg-agent']) {
    assert.equal(rosterIds.includes(hiddenId), false, `roster hides ${hiddenId}`)
  }
  assert.deepEqual(Object.keys(roster.agents[0]).sort(), ['human', 'id', 'name', 'status'])

  // 7. Renewing chatExcludedAgentsFile (touching mtime without restart) lets newer non-excluded agent be reached.
  const renewed = new Date('2026-12-31T18:00:00.000Z')
  utimesSync(excludedFile, renewed, renewed)
  await service.tool(ownChatA.sessionBinding, 'chat', { to: 'fleet:newer-agent', message: 'now allowed after list renewal' })
  assert.equal(sent.length, 3)
  assert.ok((await service.tool(ownChatA.sessionBinding, 'roster', {})).agents.some(a => a.id === 'fleet:newer-agent'))

  // 8. Breaking chatExcludedAgentsFile at runtime (e.g. world-readable or removed) fails closed immediately without restart.
  chmodSync(excludedFile, 0o644)
  await assert.rejects(service.tool(ownChatA.sessionBinding, 'chat', { to: 'fleet:lean-prover', message: 'must fail closed' }), /unavailable/)
  await assert.rejects(service.tool(ownChatA.sessionBinding, 'roster', {}), /unavailable/)
  assert.deepEqual((await service.tool(ownChatA.sessionBinding, 'inbox', {})).messages, [])
  await assert.rejects(service.tool(ownChatA.sessionBinding, 'thread', { message_id: ownClean.id }), /not readable/)
})

test('chatMessagesSince: a chat reads everybody from that moment on, and nothing from before', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-chat-since-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(() => store.close())
  for (const name of ['writer', 'reader']) store.upsertAgent({ id: `fleet:${name}`, friendly_name: name, labels: [], dead: false, human: false })
  const since = '2026-12-22T00:00:00-05:00'
  const file = join(dir, 'note.txt'), bytes = Buffer.from('a note')
  writeFileSync(file, bytes)
  const inline_attachments = [{ id: 0, type: 'file', name: 'note.txt', url: `/api/file?path=${encodeURIComponent(file)}`, mimeType: 'text/plain', size: bytes.length, sha256: sha256Buffer(bytes) }]
  const add = async (timestamp, text, metadata = {}) => Number((await store.insertEventRecord({ type: 'chat', from: 'fleet:writer', to: 'fleet:reader', timestamp, text, metadata }, { notify: false })).id)
  const old = [await add('2026-09-01T12:00:00.000Z', 'proof from the fall'), await add('2026-12-22T04:59:59.999Z', 'proof just before', { inline_attachments })]
  const fresh = [await add('2026-12-22T05:00:00.000Z', 'proof at midnight', { inline_attachments }), await add('2027-01-01T05:00:00.000Z', 'proof last night')]
  // An amendment repeats what the original said, whenever it is made.
  const amendment = async (timestamp, amends) => Number((await store.insertEventRecord({ type: 'amend', from: 'fleet:writer', to: 'fleet:reader', timestamp, text: 'proof just before', metadata: { amends, inline_attachments } }, { notify: false })).id)
  old.push(await amendment('2027-01-01T05:30:00.000Z', old[1]))
  const amended = await amendment('2027-01-01T05:31:00.000Z', fresh[0])
  const handIn = await add('2027-01-01T06:00:00.000Z', 'finished', { type: 'mailbox_complete', mailbox_kind: 'build', detail: { project: HAND_IN } })
  await store.upsertTask({ id: 'fleet:old-task', agent: 'fleet:writer', status: 'pending', delegated_at: '2026-12-01T00:00:00.000Z', description: 'from the fall' })
  await store.upsertTask({ id: 'fleet:new-task', agent: 'fleet:writer', status: 'pending', delegated_at: '2026-12-30T00:00:00.000Z', description: 'from this week' })

  const token = 'e'.repeat(64)
  const searched = []
  const service = createHostedEvents({ namespace: 'since-test', callbackOrigins: [], bindings: [
    { recipientId: 'fleet:connector', hostedThreadId: 'web', tokenEnv: 'TOK', initializeClient: true, chatLogin: {}, chatProjects: LISTED, chatMessages: 'all', chatMessagesSince: since, fleetRead: true, fleetChat: { mode: 'local' } },
  ] }, { fleetStore: store, studentProject, environment: { TOK: token }, attachmentFiles: { uploadsDir: dir, serverOrigins: ['https://app.example'] }, sendChat: async () => ({ ok: true }),
    fleetSearchStore: { getFleetEventsPage: async options => store.getFleetEventsPage(options),
      searchAll: async (_query, options) => searched.push(options) && store.getFleetEventsPage({ agent: options.agent, limit: options.limit }).map(event => ({ ...event, source: 'fleet' })) } })
  const [holder] = await service.authenticateOwner(`Bearer ${token}`)
  const { session_key } = (await service.toolResult(holder, 'login', { name: 'web-chat' })).structuredContent
  const { binding } = await service.resolveRequest([holder], null, 'tools/call', { name: 'hosted_binding', arguments: { session_key } })
  const call = (name, args) => service.tool(binding, name, args)

  for (const id of fresh) assert.ok((await call('thread', { message_id: id })).event, 'reads what other agents said since')
  for (const id of old) {
    await assert.rejects(call('thread', { message_id: id }), /only what was said from 2026-12-22/)
    await assert.rejects(call('chat', { to: 'fleet:writer', message: 'about that', reply_to: id }), /not readable/)
  }
  await assert.rejects(call('thread', { message_id: handIn }), /student's work/)
  assert.ok((await call('thread', { message_id: amended })).event)
  assert.deepEqual((await call('thread', { agent_id: 'fleet:writer', types: ['amend'] })).messages.map(row => row.id), [amended])
  const all = await call('thread', { agent_id: 'fleet:writer', types: ['chat'] })
  assert.deepEqual(all.messages.map(row => row.id), fresh)
  assert.equal(all.reads_only_from, since)
  // A backfilled old record among new ones neither shows nor ends the history.
  const backfilled = await add('2026-09-02T12:00:00.000Z', 'proof filled in later'), latest = await add('2027-01-01T07:00:00.000Z', 'proof just now')
  const first = await call('thread', { agent_id: 'fleet:writer', types: ['chat'], limit: 2 })
  assert.deepEqual([first.messages.map(row => row.id), first.has_more, first.next_before_id], [[latest], true, backfilled])
  const second = await call('thread', { agent_id: 'fleet:writer', types: ['chat'], limit: 2, before_id: first.next_before_id })
  assert.deepEqual(second.messages.map(row => row.id), [fresh[1]])
  fresh.push(latest)
  assert.deepEqual((await call('search', { query: 'proof', agent_id: 'fleet:writer' })).results.filter(row => row.type === 'chat').map(row => row.id).sort((a, b) => a - b), fresh)
  assert.deepEqual((await call('attachment', { event_id: fresh[0], attachment_id: 0 })).bytes, bytes)
  for (const id of old.slice(1)) await assert.rejects(call('attachment', { event_id: id, attachment_id: 0 }), /not readable/)
  assert.equal(searched[0].since, '2026-12-22T05:00:00.000Z', 'older matches take none of the results')
  const tasks = await call('tasks', {})
  assert.deepEqual([tasks.tasks.map(task => task.id), 'total' in tasks], [['fleet:new-task'], false])
  await store.upsertTask({ id: 'fleet:older-task', agent: 'fleet:writer', status: 'pending', delegated_at: '2026-11-01T00:00:00.000Z', description: 'older still' })
  const some = await call('tasks', { limit: 2 })
  assert.deepEqual([some.tasks.map(task => task.id), some.next_cursor, some.has_more], [['fleet:new-task'], null, false])
  await assert.rejects(call('tasks', { task_id: 'fleet:old-task' }), /only what was said from/)
  assert.ok((await call('tasks', { task_id: 'fleet:new-task' })).task)

  // Its own mail from before the date is neither shown nor counted.
  const mail = async (timestamp, text) => Number((await store.insertEventRecord({ type: 'chat', from: 'fleet:writer', to: binding.recipientId, timestamp, text, unread: true, metadata: {} }, { notify: false })).id)
  await mail('2026-10-01T12:00:00.000Z', 'old mail')
  const newMail = await mail('2026-12-31T12:00:00.000Z', 'new mail')
  for (const view of [undefined, 'recent']) {
    const inbox = await call('inbox', view ? { view } : {})
    assert.deepEqual([inbox.messages.map(row => row.id), inbox.unread_count], [[newMail], 1])
  }
  assert.equal((await service.toolResult(holder, 'login', { session_key })).structuredContent.unread_count, 1)

  // A record whose time cannot be read counts as old. Other chats are unchanged.
  assert.equal(withheldFromOutsideChat({ type: 'chat', metadata: {} }, studentProject, { ...chat, chatMessagesSince: since }), true)
  assert.equal(withheldFromOutsideChat({ type: 'chat', metadata: {} }, studentProject, chat), false)

  const { validateHostedEventsConfig } = await import('../../shared/hosted-events-config.mjs')
  const config = extra => ({ namespace: 'n', callbackOrigins: [], bindings: [{ recipientId: 'fleet:c', hostedThreadId: 'w', tokenEnv: 'TLDA_GEMINI_CHAT_LOGIN_TOKEN', initializeClient: true, chatLogin: { prefix: 'gemini' }, fleetRead: true, fleetChat: { mode: 'local' }, ...extra }] })
  validateHostedEventsConfig(config({ chatMessages: 'all', chatMessagesSince: since }))
  for (const extra of [{ chatMessages: 'own', chatExcludedAgentsFile: '/x', chatMessagesSince: since }, { chatMessagesSince: since }, { chatMessages: 'all', chatMessagesSince: '2026-12-22' }, { chatMessages: 'all', chatMessagesSince: new Date(since) }, { chatMessages: 'all', chatMessagesSince: '2026-13-45T00:00:00Z' }]) {
    assert.throws(() => validateHostedEventsConfig(config(extra)), /chatMessagesSince/)
  }
})
