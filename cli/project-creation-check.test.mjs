/**
 * An agent's new project starts archived and names the agent, and the agent is
 * told when the document is already in a project. Its course items cite a
 * person's message. Everybody else creates projects as before
 * (server/lib/project-creation.mjs). Clearing out what agents leave behind is
 * at the end (server/lib/project-strays.mjs).
 *
 * The real commands run against a real server whose fleet store holds a person,
 * an agent and a message from each. Only the machine daemon is a stand-in: it
 * records what it was asked and answers that the checkout is linked.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createSocketServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import test, { after, before } from 'node:test'

import { FleetStore } from '../server/lib/fleet-store.mjs'
import { startServer, stopServer, unusedPort } from '../server/lib/unified-server-test-harness.mjs'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'

const CLI = join(import.meta.dirname, 'tlda.mjs')
const DEV_CLI = join(import.meta.dirname, 'tlda-dev.mjs')
const AGENT = 'fleet:a0a0a0a0'

let root, server, daemon, socketPath, env, base, fromPerson, fromAgent, previousTls
const daemonCalls = []

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })

function checkout(name, files = { 'doc.md': '# Doc\n' }) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', 'Author')
  git(dir, 'config', 'user.email', 'author@example.com')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'work')
  return dir
}

function run(cwd, args, { agent = false, cli = CLI } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [cli, ...args, '--server', base], { cwd, env: { ...env, ...(agent ? { FLEET_ID: AGENT } : {}) } })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { out += chunk })
    child.on('close', code => resolve({ code, out }))
  })
}

async function record(name) {
  const response = await fetch(`${base}/api/projects/${name}`)
  return response.status === 404 ? null : response.json()
}
const archivedNames = async () => (await (await fetch(`${base}/api/projects/archived`)).json()).projects.map(p => p.name)
// What the index page lists.
const indexNames = async () => Object.keys((await (await fetch(`${base}/docs/manifest.json`)).json()).documents)

// A FleetStore given no path opens the machine's own chat database, so every
// path here is this test's own and is checked before anything is written.
function openTestStore(path) {
  assert.ok(root && path?.startsWith(root + sep), `test store path ${path} is outside ${root}`)
  const store = new FleetStore(path, { taskDoc: false })
  assert.equal(store.dbPath, path)
  assert.equal(realpathSync(store.db.name), path)
  return store
}

before(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-creation-')))
  previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

  const home = join(root, 'home')
  const configDir = join(root, 'config')
  const bin = join(root, 'bin')
  for (const dir of [home, configDir, bin]) mkdirSync(dir)
  // `gh` records that it ran, so a refusal that came too late is visible.
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho ran >> ${JSON.stringify(join(root, 'gh-ran'))}\nexit 1\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  env = { ...process.env, HOME: home, TLDA_CONFIG_DIR: configDir, PATH: `${bin}:${process.env.PATH}`, NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_NO_WARNINGS: '1' }
  const inherited = Object.keys(env).filter(key => key.startsWith('FLEET_') || (key.startsWith('TLDA_') && key !== 'TLDA_CONFIG_DIR'))
  for (const key of inherited) delete env[key]
  execFileSync(process.execPath, [CLI, 'config', 'init'], { env, stdio: 'ignore' })

  const fleetDb = join(root, 'fleet.db')
  const store = openTestStore(fleetDb)
  store.upsertAgent({ id: 'fleet:dana', friendly_name: 'dana', human: true, registered_at: new Date().toISOString() })
  store.upsertAgent({ id: AGENT, friendly_name: 'some-agent', registered_at: new Date().toISOString() })
  await store.chat('fleet:dana', [AGENT], 'please set this up as a project')
  await store.chat(AGENT, ['fleet:dana'], 'I will make a project')
  const ids = store.db.prepare("SELECT id, from_id FROM events WHERE type = 'chat' ORDER BY id").all()
  fromPerson = ids.find(row => row.from_id === 'fleet:dana').id
  fromAgent = ids.find(row => row.from_id === AGENT).id
  store.db.close()

  server = await startServer({
    port: await unusedPort(), projectsDir: join(root, 'projects'), fleetDb,
    bindingRegistry: join(root, 'bindings.json'),
    env: { ...Object.fromEntries(inherited.map(key => [key, undefined])), XDG_DATA_HOME: undefined, HOME: home, TLDA_CONFIG_DIR: configDir },
  })
  base = server.origin

  const environment = execFileSync(process.execPath, ['-e', "import('../shared/config.mjs').then(m => process.stdout.write(m.getActiveEnvName()))"], { cwd: import.meta.dirname, env, encoding: 'utf8' })
  socketPath = daemonLifecycleSocketPath(configDir, environment)
  mkdirSync(dirname(socketPath), { recursive: true })
  rmSync(socketPath, { force: true })
  daemon = createSocketServer(socket => {
    let body = ''
    socket.on('data', chunk => { body += chunk })
    socket.on('end', () => {
      const request = JSON.parse(body)
      daemonCalls.push(request)
      socket.end(`${JSON.stringify({ ok: true, result: { linked: true } })}\n`)
    })
  })
  await new Promise(resolve => daemon.listen(socketPath, resolve))
})

after(async () => {
  daemon?.close()
  if (socketPath) rmSync(socketPath, { force: true })
  await stopServer(server)
  if (previousTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
  else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls
  rmSync(root, { recursive: true, force: true })
})

test('project link: an agent makes an archived project that names it, and a person makes a visible one', async () => {
  const dir = checkout('link')
  const agents = await run(dir, ['project', 'link', 'by-agent', 'doc.md'], { agent: true })
  assert.equal(agents.code, 0, agents.out)
  assert.match(agents.out, /"by-agent" starts archived: it opens from its link/)
  assert.doesNotMatch(agents.out, /already/)
  const made = await record('by-agent')
  assert.equal(made.archived, true)
  assert.equal(made.createdByAgent, AGENT)
  assert.ok(!(await indexNames()).includes('by-agent'))
  assert.equal(daemonCalls.filter(call => call.params.project === 'by-agent' && !call.params.preflightOnly).length, 1, 'its folder is linked and submitted as any other')

  const person = await run(dir, ['project', 'link', 'linked', 'doc.md'])
  assert.equal(person.code, 0, person.out)
  assert.doesNotMatch(person.out, /archived/)
  const own = await record('linked')
  assert.equal(own.archived, undefined)
  assert.equal(own.createdByAgent, undefined)
  assert.ok((await indexNames()).includes('linked'))

  const relinked = await run(dir, ['project', 'link', 'linked', 'doc.md'], { agent: true })
  assert.equal(relinked.code, 0, relinked.out)
  assert.ok((await indexNames()).includes('linked'), 'an agent relinking a person\'s project leaves it where it was')
})

const PAPER = Array.from({ length: 12 }, (_, i) => `Sentence number ${i} of a paper about estimating things.`).join('\n\n')

test('an agent copying a project is told where the real one is, and is not stopped', async () => {
  const dir = checkout('paper', { 'paper.md': `# Paper\n\n${PAPER}\n` })
  assert.equal((await run(dir, ['project', 'link', 'real-one', 'paper.md', '--title', 'The Real One'])).code, 0)
  // The stand-in daemon submits nothing, so put the source where a submission would.
  writeFileSync(join(root, 'projects', 'real-one', 'source', 'paper.md'), `# Paper\n\n${PAPER}\n`)
  const copy = checkout('elsewhere', { 'renamed.md': `# Trying something\n\n${PAPER.replace('number 3', 'number three')}\n`, 'other.md': '# Other\n\nA different document with its own words in it.\n' })

  const copied = await run(copy, ['project', 'link', 'my-attempt', 'renamed.md'], { agent: true })
  assert.equal(copied.code, 0, copied.out)
  assert.match(copied.out, /already a project here:\n +The Real One: https?:\/\/\S+\/\?project=real-one\n/)
  assert.match(copied.out, /Edit the real one\. It is safe: every version is saved/)
  assert.ok(await record('my-attempt'))

  const scratch = await run(copy, ['project', 'scratch', 'renamed.md'], { agent: true })
  assert.equal(scratch.code, 0, scratch.out)
  assert.match(scratch.out, /project=real-one/)
  assert.doesNotMatch(scratch.out, /project=my-attempt/, 'another agent copy is not the real one')

  const named = await run(copy, ['project', 'link', 'real-one-test', 'other.md'], { agent: true })
  assert.match(named.out, /project=real-one/, 'its name says what it copies')
  const unrelated = await run(copy, ['project', 'link', 'unrelated', 'other.md'], { agent: true })
  assert.doesNotMatch(unrelated.out, /already/)
  const person = await run(copy, ['project', 'link', 'persons-copy', 'renamed.md'])
  assert.doesNotMatch(person.out, /already/)
})

test('a test copy is created archived, and taking it off the archive keeps it', async () => {
  const dir = checkout('try')
  const made = await run(dir, ['project', 'link', 'try-it', 'doc.md', '--test'], { agent: true })
  assert.equal(made.code, 0, made.out)
  const project = await record('try-it')
  assert.equal(project.test, true)
  assert.equal(project.archived, true)
  assert.ok((await archivedNames()).includes('try-it'))
  assert.ok(!(await indexNames()).includes('try-it'))

  const restored = await fetch(`${base}/api/projects/try-it/archive`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"archived":false}' })
  assert.equal(restored.status, 200)
  const kept = await record('try-it')
  assert.equal(kept.archived, false)
  assert.equal(Object.hasOwn(kept, 'test'), false)
  assert.ok((await indexNames()).includes('try-it'))
})

test('tlda-dev makes test copies, and relinking a real project with it leaves the project on the index', async () => {
  const dir = checkout('dev', { 'doc.md': '# Doc\n', 'page.qmd': '---\ntitle: Page\n---\n' })
  for (const [name, file] of [['dev-md', 'doc.md'], ['dev-qmd', 'page.qmd']]) {
    const made = await run(dir, ['project', 'link', name, file], { agent: true, cli: DEV_CLI })
    assert.equal(made.code, 0, made.out)
    assert.equal((await record(name)).test, true)
    assert.equal((await record(name)).archived, true)
  }
  assert.equal((await run(dir, ['project', 'link', 'real-paper', 'doc.md'])).code, 0)
  const relinked = await run(dir, ['project', 'link', 'real-paper', 'doc.md'], { agent: true, cli: DEV_CLI })
  assert.equal(relinked.code, 0, relinked.out)
  assert.ok(!(await record('real-paper')).archived, 'relinking archived a real project')
  assert.ok((await indexNames()).includes('real-paper'))
})

test('book link: a citation counts when a person on this server wrote it, and one citation covers every item, and a refusal leaves no worktree or branch', async () => {
  const dir = checkout('book', {
    '_quarto.yml': 'project:\n  type: book\nbook:\n  title: B\n  chapters:\n    - one.qmd\n    - two.qmd\n',
    'one.qmd': '---\ntitle: One\n---\n', 'two.qmd': '---\ntitle: Two\n---\n',
  })
  const refused = await run(dir, ['book', 'link'], { agent: true })
  assert.notEqual(refused.code, 0)
  assert.match(refused.out, /No project was created/)
  assert.equal(existsSync(join(dir, '_projects')), false)
  assert.equal(git(dir, 'branch', '--list', 'tlda/*'), '')

  for (const [approval, why] of [
    [`chat#${fromAgent}`, /was written by some-agent, not by a person/],
    ['chat#99999999', /this server has no message chat#99999999/],
    ['yes', /"yes" is not a chat message id/],
  ]) {
    const cited = await run(dir, ['book', 'link', '--approval', approval], { agent: true })
    assert.notEqual(cited.code, 0)
    assert.match(cited.out, why)
  }

  const linked = await run(dir, ['book', 'link', '--approval', `chat#${fromPerson}`], { agent: true })
  assert.match(linked.out, /2 created, 0 already existed, 0 failed/)
  assert.equal((await record('one')).archived, undefined, 'a book shows only items that are not archived')
  assert.equal((await record('one')).createdByAgent, AGENT)
  const again = await run(dir, ['book', 'link'], { agent: true })
  assert.match(again.out, /0 created, 2 already existed, 0 failed/, 'items that exist need no citation')
})

test('classroom new: a refusal leaves no worktree or branch', async () => {
  const dir = checkout('course', { '_quarto.yml': 'project:\n  type: book\nbook:\n  title: C\n  chapters:\n    - index.qmd\n', 'index.qmd': '# C\n' })
  const refused = await run(dir, ['classroom', 'new', 'chapter', 'extra', '--unscheduled'], { agent: true })
  assert.notEqual(refused.code, 0)
  assert.match(refused.out, /No project was created/)
  assert.equal(existsSync(join(dir, '_projects')), false)
  assert.equal(git(dir, 'branch', '--list', 'tlda/*'), '')
})

test('classroom setup: refused before it renders or links anything', async () => {
  const dir = checkout('setup')
  const work = join(root, 'setup-work')
  const calls = daemonCalls.length
  const refused = await run(dir, ['classroom', 'setup', '--course', 'c', '--course-title', 'C', '--instructor-preferred-name', 'D', '--instructor-login', 'd',
    '--assignment', 'hw1', '--assignment-title', 'HW 1', '--due', '2027-01-01T00:00:00Z', '--homework-root', dir, '--homework', 'homework/hw1.qmd',
    '--handout-generator', 'make.py', '--work-dir', work], { agent: true })
  assert.notEqual(refused.code, 0)
  assert.match(refused.out, /No project was created/)
  assert.equal(daemonCalls.length, calls)
  assert.equal(existsSync(work), false)
})

test('a request that names no caller creates a project, as a new server seeding itself does', async () => {
  const post = body => fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ documentRoots: [{ path: 'main.md', format: 'markdown' }], ...body }) })
  assert.equal((await post({ name: 'unattributed' })).status, 201)
  assert.equal((await post({ name: 'by-a-person', actor: 'fleet:dana' })).status, 201)
  const refused = await post({ name: 'course-item', actor: AGENT, courseItem: true })
  assert.equal(refused.status, 403)
  assert.equal(existsSync(join(root, 'projects', 'course-item')), false)
  const saved = JSON.parse(readFileSync(join(root, 'projects', 'unattributed', 'project.json'), 'utf8'))
  assert.equal(Object.hasOwn(saved, 'archived'), false)
})

// ---- Clearing out what agents left behind ----

const OLD = '2026-01-02T00:00:00.000Z'
const edit = (name, change) => {
  const path = join(root, 'projects', name, 'project.json')
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...change }))
}
async function agentMade(name, change = {}) {
  const response = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, actor: AGENT, documentRoots: [{ path: 'main.md', format: 'markdown' }] }) })
  assert.equal(response.status, 201)
  edit(name, { createdAt: OLD, ...change })
}
const mark = (name, meta) => writeFileSync(join(root, 'projects', name, 'sync-snapshot.json'), JSON.stringify({
  documents: [{ state: { typeName: 'shape', type: 'highlight', id: 'shape:a', meta } }] }))

test('strays: only what agents made and nobody uses is listed, archived or removed', async () => {
  for (const name of ['stray-one', 'stray-two', 'agent-marked', 'stray-visible']) await agentMade(name)
  mark('agent-marked', { createdBy: 'claude', fleet_id: AGENT, createdAt: Date.parse(OLD) })
  // What the app itself leaves on a canvas when somebody opens it.
  writeFileSync(join(root, 'projects', 'stray-two', 'sync-snapshot.json'), JSON.stringify({ documents: [
    { state: { typeName: 'shape', type: 'geo', id: 'shape:wm-project-layer-model', meta: { wmLayerModel: {} } } },
    { state: { typeName: 'shape', type: 'geo', id: 'shape:fleet-hud-anchor--dana--1', meta: { authorId: 'viewer-3', createdAt: Date.parse(OLD) } } },
  ] }))
  edit('stray-visible', { archived: false })
  await agentMade('person-marked'); mark('person-marked', { authorId: 'viewer-3', createdAt: Date.parse(OLD) })
  await agentMade('person-noted'); mark('person-noted', { fleet_id: 'fleet:dana', createdAt: Date.parse(OLD) })
  await agentMade('person-starred')
  for (const starred of [true, false]) await fetch(`${base}/api/projects/person-starred/star`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ starred }) })
  await fetch(`${base}/api/projects/person-starred/archive`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"archived":true}' })
  await agentMade('person-opened', { lastOpenedAt: new Date().toISOString() })
  await agentMade('in-a-course', { courseItem: true })
  assert.equal((await run(root, ['project', 'link', 'x'])).code, 1)
  await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'persons-old', documentRoots: [{ path: 'main.md', format: 'markdown' }] }) })
  edit('persons-old', { createdAt: OLD })

  const { strays, kept } = await (await fetch(`${base}/api/projects/strays`)).json()
  assert.deepEqual(strays.map(p => p.name).sort(), ['agent-marked', 'stray-one', 'stray-two', 'stray-visible'])
  assert.deepEqual([strays[0].agentName, strays[0].createdAt], ['some-agent', OLD])
  const why = Object.fromEntries(kept.map(p => [p.name, p.reason]))
  assert.equal(why['person-marked'], 'a person marked it')
  assert.equal(why['person-noted'], 'a person marked it')
  assert.equal(why['person-starred'], 'a person brought it out')
  assert.equal(why['person-opened'], 'it is in use')
  assert.equal(why['in-a-course'], 'it is part of a course or a book')
  assert.equal(why['by-agent'], 'it is in use')
  assert.ok(![...strays, ...kept].some(p => p.name === 'persons-old'))

  const listed = await run(root, ['project', 'strays'], { agent: true })
  assert.match(listed.out, /stray-one +made 2026-01-02 by some-agent, changed 2026-01-02, never opened by a person/)

  const archived = await run(root, ['project', 'strays', '--archive', 'stray-visible', 'stray-two'], { agent: true })
  assert.equal(archived.code, 0, archived.out)
  assert.equal((await record('stray-visible')).archived, true)

  const removed = await run(root, ['project', 'strays', '--remove', 'stray-one', 'person-marked', 'persons-old', 'agent-marked', 'person-opened'], { agent: true })
  assert.equal(removed.code, 1)
  assert.match(removed.out, /Removed stray-one\. tlda's copy is in the Trash: (.+)/)
  assert.match(removed.out, /Removed agent-marked/)
  assert.match(removed.out, /person-marked was not removed: a person marked it/)
  assert.match(removed.out, /persons-old was not removed: it is not recorded as made by an agent/)
  assert.match(removed.out, /person-opened was not removed: it is in use/)
  assert.equal(await record('stray-one'), null)
  for (const name of ['person-marked', 'persons-old', 'person-opened', 'stray-two']) assert.ok(await record(name), name)
  const trashed = removed.out.match(/stray-one\. tlda's copy is in the Trash: (.+)/)[1].trim()
  assert.ok(trashed.startsWith(root + sep), `test Trash ${trashed} is outside ${root}`)
  assert.equal(JSON.parse(readFileSync(join(trashed, 'project.json'), 'utf8')).name, 'stray-one')
})

test('strays: a project from before makers were recorded is one once its maker is said', async () => {
  const strays = (...args) => run(root, ['project', 'strays', ...args], { agent: true })
  for (const name of ['old-by-agent', 'old-marked']) {
    await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] }) })
    edit(name, { createdAt: OLD })
  }
  mark('old-marked', { authorId: 'viewer-3', createdAt: Date.parse(OLD) })
  assert.doesNotMatch((await strays()).out, /old-/)

  assert.match((await strays('--made-by', 'dana', 'old-by-agent')).out, /dana is a person/)
  assert.match((await strays('--made-by', 'nobody-here', 'old-by-agent')).out, /this server has no agent nobody-here/)
  assert.equal((await record('old-by-agent')).createdByAgent, undefined)

  const said = await strays('--made-by', 'some-agent', 'old-by-agent', 'old-marked', 'no-such-project')
  assert.equal(said.code, 1)
  assert.match(said.out, /old-by-agent is recorded as made by some-agent/)
  assert.match(said.out, /no-such-project was not changed: there is no such project/)
  assert.ok((await indexNames()).includes('old-by-agent'), 'saying who made it leaves it where it was')
  const listed = (await strays()).out
  assert.match(listed, /old-by-agent +made 2026-01-02 by some-agent, changed 2026-01-02, openings not recorded before \d{4}-/)
  assert.match(listed, /old-marked +made 2026-01-02 by some-agent: a person marked it/)
})
