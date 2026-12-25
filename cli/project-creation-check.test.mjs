/**
 * An agent's new project cites a person's message or is a test copy; everybody
 * else creates projects as before (server/lib/project-creation.mjs).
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
    env: { ...Object.fromEntries(inherited.map(key => [key, undefined])), HOME: home, TLDA_CONFIG_DIR: configDir },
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

test('project link: an agent is refused before anything changes, and a person is not', async () => {
  const dir = checkout('link')
  const calls = daemonCalls.length
  const refused = await run(dir, ['project', 'link', 'linked', 'doc.md', '--github'], { agent: true })
  assert.notEqual(refused.code, 0)
  assert.match(refused.out, new RegExp(`No project was created: this request came from agent ${AGENT}, and it cites no message`))
  assert.match(refused.out, /--approval chat#<id>.*--test.*send the Markdown file in chat/s)
  assert.equal(await record('linked'), null)
  assert.equal(existsSync(join(root, 'gh-ran')), false, 'the refused command had already run gh')
  assert.equal(daemonCalls.length, calls, 'the refused command had already called the daemon')

  const person = await run(dir, ['project', 'link', 'linked', 'doc.md'])
  assert.equal(person.code, 0, person.out)
  const made = await record('linked')
  assert.equal(made.archived, undefined)
  assert.equal(made.test, undefined)
  assert.ok((await indexNames()).includes('linked'))

  const relinked = await run(dir, ['project', 'link', 'linked', 'doc.md'], { agent: true })
  assert.equal(relinked.code, 0, `an agent relinks an existing project without citing anyone:\n${relinked.out}`)
})

test('a citation counts when a person on this server wrote it', async () => {
  const dir = checkout('cited')
  for (const [approval, why] of [
    [`chat#${fromAgent}`, /was written by some-agent, not by a person/],
    ['chat#99999999', /this server has no message chat#99999999/],
    ['yes', /"yes" is not a chat message id/],
  ]) {
    const refused = await run(dir, ['project', 'link', 'cited', 'doc.md', '--approval', approval], { agent: true })
    assert.notEqual(refused.code, 0)
    assert.match(refused.out, why)
    assert.equal(await record('cited'), null)
  }
  const admitted = await run(dir, ['project', 'link', 'cited', 'doc.md', '--approval', `chat#${fromPerson}`], { agent: true })
  assert.equal(admitted.code, 0, admitted.out)
  assert.equal((await record('cited')).archived, undefined)
})

test('project scratch is checked too', async () => {
  const dir = checkout('scratch', { 'idea.md': '# Idea\n' })
  const refused = await run(dir, ['project', 'scratch', 'idea.md'], { agent: true })
  assert.notEqual(refused.code, 0)
  assert.match(refused.out, /No project was created/)
  assert.equal(await record('scratch-idea'), null)
  const person = await run(dir, ['project', 'scratch', 'idea.md'])
  assert.equal(person.code, 0, person.out)
  assert.ok(await record('scratch-idea'))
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

test('book link: one citation covers every item, and a refusal leaves no worktree or branch', async () => {
  const dir = checkout('book', {
    '_quarto.yml': 'project:\n  type: book\nbook:\n  title: B\n  chapters:\n    - one.qmd\n    - two.qmd\n',
    'one.qmd': '---\ntitle: One\n---\n', 'two.qmd': '---\ntitle: Two\n---\n',
  })
  const refused = await run(dir, ['book', 'link'], { agent: true })
  assert.notEqual(refused.code, 0)
  assert.match(refused.out, /No project was created/)
  assert.equal(existsSync(join(dir, '_projects')), false)
  assert.equal(git(dir, 'branch', '--list', 'tlda/*'), '')

  const linked = await run(dir, ['book', 'link', '--approval', `chat#${fromPerson}`], { agent: true })
  assert.match(linked.out, /2 created, 0 already existed, 0 failed/)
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
  const refused = await post({ name: 'by-an-agent', actor: AGENT })
  assert.equal(refused.status, 403)
  assert.equal(existsSync(join(root, 'projects', 'by-an-agent')), false)
  const saved = JSON.parse(readFileSync(join(root, 'projects', 'unattributed', 'project.json'), 'utf8'))
  assert.equal(Object.hasOwn(saved, 'archived'), false)
})
