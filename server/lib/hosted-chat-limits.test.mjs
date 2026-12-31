import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ClassroomStore } from './classroom-store.mjs'
import { attachmentWithheld, paperFileForChat, studentProjects, withheldFromOutsideChat } from './hosted-chat-limits.mjs'
import { createHostedDocuments } from './hosted-documents.mjs'
import { createHostedFleetReader } from './hosted-fleet-reader.mjs'

const HAND_IN = 'submission-week1-course:somebody', OLD = 'older-hand-in', agent = 'fleet:worker'
const studentProject = studentProjects({ submissionDocumentOwner: name => name === OLD ? { studentId: 's' } : null })
const LISTED = ['book', 'course-book'], UNKNOWN = 'reading-2026'
const chat = { recipientId: 'fleet:chat', chatSession: 'x', documentRead: true, fleetRead: true, chatProjects: LISTED }, other = { ...chat, chatSession: undefined, chatProjects: undefined }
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
