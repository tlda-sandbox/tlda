// The daemon's part for papers, run for real: its own process, real folders,
// real Git, its records through the real buffer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BrokerBuffer } from './broker-transport.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { createPartClient } from './part-client.mjs'

const SCRIPT = fileURLToPath(new URL('./papers-process.mjs', import.meta.url))

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(what, check, ms = 15_000) {
  for (const end = Date.now() + ms; ;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`)
    await sleep(25)
  }
}
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

// A linked paper and the server's repository. The address of the one leads to
// the other through Git's own configuration.
async function paper(t) {
  // A Mac's temporary folder is behind a link, and a rename answers with the real path.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-papers-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const remote = join(root, 'paper.git'), checkout = join(root, 'checkout')
  const metadata = { name: 'paper', mainFile: 'main.tex', documentRoots: ['main.tex'] }
  const http = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(request.url === '/api/projects/paper' ? metadata
      : request.url === '/api/projects/paper/source-head' ? { revision: git(remote, 'for-each-ref', '--format=%(objectname)', 'refs/tlda/source/paper') } : {}))
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  t.after(() => http.close())
  const server = `http://127.0.0.1:${http.address().port}`
  const global = join(root, 'gitconfig')
  writeFileSync(global, `[user]\n\tname = fixture\n\temail = fixture@example.test\n[init]\n\tdefaultBranch = main\n[url "${remote}"]\n\tinsteadOf = ${server}/git/paper\n`)
  const before = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = global
  t.after(() => { if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before })
  git(root, 'init', '-q', '--bare', remote)
  git(root, 'init', '-q', '-b', 'main', checkout)
  const save = (text, dir = checkout) => writeFileSync(join(dir, 'main.tex'), text)
  save('first\n')
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'base'); git(checkout, 'checkout', '-qb', 'tlda/paper')
  writeFileSync(join(root, 'worlds.json'), '{}')
  // What the server has accepted, in the order it did. As the real one, it
  // takes a proposal only when it descends from what it has.
  const accepted = []
  const accept = revision => {
    const has = git(remote, 'for-each-ref', '--format=%(objectname)', 'refs/tlda/source/paper')
    if (has) try { git(remote, 'merge-base', '--is-ancestor', has, revision) } catch { return false }
    if (has === revision) return true
    git(remote, 'update-ref', 'refs/tlda/source/paper', revision)
    accepted.push(git(remote, 'show', `${revision}:main.tex`))
    return true
  }
  const settings = { name: 'papers', daemonKey: 'box:test', machineId: 'box', envName: 'test', environments: ['test'], server, storeUrl: server, token: null,
    bootId: 1, bindingsFile: join(root, 'bindings.json'), projectWorldsFile: join(root, 'worlds.json'), lockFile: join(root, 'papers.lock'),
    bufferFile: join(root, 'buffer.sqlite'), executionsFile: join(root, 'executions.sqlite'), localSocket: join(root, 'socket'),
    droppedDocumentsFile: join(root, 'dropped.json'), manager: { quietMs: 20 } }
  const links = createGitSyncManager({ bindingsFile: settings.bindingsFile, daemonId: 'box:test', server, log: { info() {}, warn() {}, error() {} } })
  await links.bindSource('paper', checkout, { documentRoots: ['main.tex'] })
  return { root, remote, checkout, save, accept, metadata, settings, history: () => accepted,
    trailers: () => git(remote, 'log', '-1', '--format=%B', 'refs/tlda/source/paper'),
    linked: () => links.getSourceDir('paper') }
}

// The daemon's place: it starts the part, answers for the agents', and is the
// server behind the buffer, which accepts what is proposed.
function daemon(t, h, { onSubmitted = async () => {}, resolveProposalActor = () => ({ actor: 'fleet:writer', consume: () => {} }), prepareDirectoryMove = () => () => null, onWelcome = null } = {}) {
  const lines = [], sent = [], replies = new Map()
  const log = Object.fromEntries(['info', 'warn', 'error'].map(level => [level, line => lines.push(`${level}: ${line}`)]))
  const buffer = new BrokerBuffer(h.settings.bufferFile)
  const agents = { resolveProposalActor: request => resolveProposalActor(request), prepareDirectoryMove: move => prepareDirectoryMove(move) }
  async function admit({ revision }) {
    if (!h.accept(revision)) return { ok: true, submissionId: revision, state: 'killed', startedOnce: false, terminalReason: 'needs-rebase' }
    await onSubmitted({ revision })
    return { ok: true, submissionId: revision, state: 'accepted' }
  }
  function receive(payload) {
    const message = JSON.parse(payload)
    sent.push(message)
    if (message.type === 'rpc-reply') replies.get(message.id)?.(message)
    else if (message.type === 'source-proposal-admit') void admit(message).then(result => part.post({ frame: { type: 'reply', id: message.id, result } }))
    else if (message.type === 'source-bindings-set') part.post({ frame: { type: 'reply', id: message.id, result: { ok: true } } })
  }
  const part = createPartClient({
    name: 'papers', script: SCRIPT, settings: h.settings, log, restartMs: [50],
    operations: { ask: (_agents, op, args) => agents[op](...args) },
    onReady: () => {
      part.post({ state: { connected: true, maxPayload: null, inspect: { usable: true } }, connection: {} })
      part.post({ frame: { type: 'daemon-welcome' } })
      onWelcome?.(part)
    },
    onMessage: message => {
      if (message.live) receive(message.live[1])
      else if (message.buffered) for (const row of buffer.head()) { buffer.remove(row.id); receive(row.payload) }
    },
  })
  t.after(async () => { await part.stop('the test is over'); buffer.close() })
  let requests = 0
  const rpc = (op, params) => new Promise((resolve, reject) => {
    const id = `request-${++requests}`
    replies.set(id, ({ result, error }) => { replies.delete(id); if (error) reject(new Error(error)); else resolve(result) })
    part.post({ frame: { type: 'rpc', id, op, ...params } })
  })
  const local = (op, params) => part.call('local', op, params, () => {})
  return { part, lines, sent, rpc, local, start: async () => {
    part.start()
    await until('the first version', () => h.history().length === 1)
  } }
}

test('a save is accepted through the daemon, with the name of who made it', async t => {
  const h = await paper(t)
  const { part, sent, rpc, local, start } = daemon(t, h)
  await start()
  assert.notEqual(part.pid, process.pid)
  h.save('second\n')
  await until('the save', () => h.history().at(-1) === 'second')
  assert.match(h.trailers(), /fleet:writer/)
  const admission = sent.findLast(message => message.type === 'source-proposal-admit')
  assert.equal(admission.editedBy, 'fleet:writer')
  assert.equal(admission.fleet_operation.sender, 'box:test')
  assert.equal((await rpc('project-source-directory', { project: 'paper' })).sourceDir, h.checkout)
  await assert.rejects(rpc('project-source-directory', { project: 'unknown' }), /no linked checkout/)
  assert.deepEqual((await local('project-source-status', {})).map(({ project }) => project), ['paper'])
  const { pid } = part
  await part.stop('enough')
  assert.equal(alive(pid), false)
  await assert.rejects(part.call('bindingRecords'), error => error.code === 'ERR_PROCESS_GONE' && error.outcomeUnknown === false)
})

test('a save waits one second for the name of who made it, and then goes out without', async t => {
  const h = await paper(t)
  let answer = () => ({ actor: 'fleet:writer', consume: () => {} })
  const { start } = daemon(t, h, { resolveProposalActor: request => answer(request) })
  await start()
  let asked = 0
  let reply
  answer = () => { asked++; return new Promise(resolve => { reply = resolve }) }
  const startedAt = Date.now()
  h.save('second\n')
  await until('the save', () => h.history().at(-1) === 'second')
  const took = Date.now() - startedAt
  assert.ok(took >= 1000 && took < 5000, `took ${took} ms`)
  const message = h.trailers()
  assert.match(message, /no-answer-from-daemon/)
  assert.doesNotMatch(message, /fleet:writer/)
  assert.equal(asked, 1)
  answer = () => ({ actor: 'fleet:writer', consume: () => {} })
  reply({ unknown: 'no-observed-edit' })
  await sleep(100)
  h.save('third\n')
  await until('the next', () => h.history().at(-1) === 'third')
  assert.match(h.trailers(), /fleet:writer/)
})

test('a save asks for each of its commits within one second, and settles only what was accepted', async t => {
  const h = await paper(t)
  const settled = []
  let asked = 0
  const { start } = daemon(t, h, { resolveProposalActor: async () => {
    const question = ++asked
    await sleep(730)
    return { actor: 'fleet:writer', consume: revision => { settled.push([question, revision]) } }
  } })
  await start()
  await sleep(900)
  asked = 0
  settled.length = 0
  h.save('second\n')
  await until('the save', () => h.history().at(-1) === 'second')
  assert.equal(asked, 2, 'two commits, two questions')
  // Each answer alone came within a second. Only because the first had used up
  // most of it does the second come too late, so the revision names nobody and
  // settles nothing. How long a whole save takes depends on the machine.
  await sleep(600)
  assert.deepEqual(settled, [])
  assert.match(h.trailers(), /no-answer-from-daemon/)
})

test('two saves across a restart of the process arrive, in order, and once', async t => {
  const h = await paper(t)
  let hold = null
  const { part, lines, start } = daemon(t, h, { onSubmitted: event => hold?.(event) })
  await start()
  // The server has taken A; the process dies before it hears so.
  let accepted
  const taken = new Promise(resolve => { accepted = resolve })
  hold = () => { accepted(); return new Promise(() => {}) }
  h.save('A\n')
  await taken
  hold = null
  const first = part.pid
  process.kill(first, 'SIGKILL')
  await until('its end', () => !alive(first))
  h.save('B\n')
  await until('B', () => h.history().at(-1) === 'B')
  assert.notEqual(part.pid, first)
  assert.deepEqual(h.history(), ['first', 'A', 'B'])
  assert.equal(readFileSync(join(h.checkout, 'main.tex'), 'utf8'), 'B\n')
  assert.equal(git(h.checkout, 'status', '--porcelain'), '')
  assert.ok(lines.some(line => /has exited \(SIGKILL\); starting another/.test(line)), lines.join('\n'))
  h.save('C\n')
  await until('C', () => h.history().at(-1) === 'C')
  assert.deepEqual(h.history(), ['first', 'A', 'B', 'C'])
})

test('a call under way when the process dies is unknown and not repeated; one made meanwhile waits for the next process', async t => {
  const h = await paper(t)
  const { part, start } = daemon(t, h)
  await start()
  let entered
  const inside = new Promise(resolve => { entered = resolve })
  let runs = 0
  const held = part.call('runInteractive', ['paper'], () => { runs++; entered(); return new Promise(() => {}) })
  await inside
  process.kill(part.pid, 'SIGKILL')
  const error = await held.catch(e => e)
  assert.deepEqual([error.code, error.outcomeUnknown, runs], ['ERR_PROCESS_GONE', true, 1])
  assert.equal(await part.call('runInteractive', ['paper'], () => 'done'), 'done')
})

test('a folder renamed, and a paper unlinked and linked again, while a save is on its way', async t => {
  const h = await paper(t)
  let hold = null
  const { rpc, local, part, start } = daemon(t, h, { onSubmitted: event => hold?.(event) })
  await start()
  const rename = async () => rpc('project-source-rename-directory', { project: 'paper', directoryName: 'elsewhere', expectedSourceDir: h.linked(),
    bindingId: (await part.call('bindingRecords'))[0].bindingId })
  const held = () => {
    let accepted, release
    const taken = new Promise(resolve => { accepted = resolve })
    const answer = new Promise(resolve => { release = resolve })
    hold = () => { accepted(); return answer }
    return { taken, release: () => { hold = null; release() } }
  }

  // Renamed with a save under way: done or refused, the save arrives once and
  // the link names the folder that is there.
  const first = held()
  h.save('A\n')
  await first.taken
  const moving = rename().then(result => ({ result }), error => ({ error }))
  await sleep(200)
  first.release()
  let moved = await moving
  if (moved.error) {
    assert.match(moved.error.message, /busy/)
    assert.equal(h.linked(), h.checkout)
    moved = await until('the rename', () => rename().then(result => ({ result }), () => null))
  }
  const there = join(h.root, 'elsewhere')
  assert.equal(h.linked(), there)
  writeFileSync(join(there, 'main.tex'), 'B\n')
  await until('B', () => h.history().at(-1) === 'B')
  assert.deepEqual(h.history(), ['first', 'A', 'B'])

  // Unlinked with a save under way: its late answer does not bring the link back.
  const second = held()
  writeFileSync(join(there, 'main.tex'), 'C\n')
  await second.taken
  const unlinked = local('project-source-unlink', { project: 'paper', sourceDir: there })
  await sleep(200)
  second.release()
  assert.equal((await unlinked).unlinked, true)
  assert.equal(h.linked(), null)
  // A pass that was already waiting still runs once, as it always has.
  await sleep(1000)
  writeFileSync(join(there, 'main.tex'), 'D\n')
  await sleep(500)
  assert.equal(h.linked(), null)
  assert.deepEqual(h.history(), ['first', 'A', 'B', 'C'])
  await local('project-source-link', { project: 'paper', sourceDir: there, documentRoots: ['main.tex'], projectMetadata: h.metadata, continueServerSourceHead: true })
  await until('D', () => h.history().at(-1) === 'D')
  assert.deepEqual(h.history(), ['first', 'A', 'B', 'C', 'D'])
  assert.equal(readFileSync(join(there, 'main.tex'), 'utf8'), 'D\n')
})

test('a rename waits for what the daemon does with it, and has it undone when the rename fails', async t => {
  const h = await paper(t)
  let onMoved
  const { part, rpc, start } = daemon(t, h, { prepareDirectoryMove: () => onMoved })
  await start()
  const to = join(h.root, 'elsewhere')
  const rename = moved => {
    onMoved = moved
    return until('an idle checkout', async () => rpc('project-source-rename-directory', { project: 'paper', directoryName: 'elsewhere', expectedSourceDir: h.checkout,
      bindingId: (await part.call('bindingRecords')).find(({ project }) => project === 'paper').bindingId })
      .then(result => ({ result }), error => /busy/.test(error.message) ? null : { error }))
  }

  const refused = await rename(async () => { await sleep(50); throw new Error('no room for the agents') })
  assert.match(refused.error.message, /no room for the agents/)
  assert.equal(h.linked(), h.checkout)
  assert.ok(existsSync(h.checkout) && !existsSync(to))

  let undone = 0
  const links = readFileSync(h.settings.bindingsFile, 'utf8')
  const raced = await rename(async () => {
    writeFileSync(h.settings.bindingsFile, JSON.stringify({ ...JSON.parse(links), other: { sourceDir: h.root } }))
    return async () => { await sleep(50); undone++ }
  })
  assert.match(raced.error.message, /changed during the directory move/)
  assert.equal(undone, 1)
  assert.ok(existsSync(h.checkout) && !existsSync(to))
  assert.ok(JSON.parse(readFileSync(h.settings.bindingsFile, 'utf8')).other, 'the other link is kept')
  writeFileSync(h.settings.bindingsFile, links)

  let seen = null
  const done = await rename(async () => { await sleep(50); seen = [existsSync(to), h.linked()]; return () => {} })
  assert.equal(done.result.sourceDir, to)
  assert.deepEqual(seen, [true, h.checkout])
  assert.equal(h.linked(), to)
})

if (process.argv[2] === 'daemon') {
  // Run by the test below: a daemon that is then killed.
  const part = createPartClient({ name: 'papers', script: SCRIPT, settings: JSON.parse(process.argv[3]), log: { info() {}, warn() {}, error() {} } })
  part.start()
  await part.call('bindingRecords')
  process.send({ pid: part.pid })
  setInterval(() => {}, 1000)
} else test('the process ends with its daemon, and the next one waits until it has', async t => {
  const h = await paper(t)
  const killed = fork(fileURLToPath(import.meta.url), ['daemon', JSON.stringify(h.settings)], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const { pid } = await new Promise(resolve => killed.once('message', resolve))
  assert.ok(alive(pid))
  const { part, start } = daemon(t, h)
  const started = start()
  await sleep(700)
  assert.equal(part.ready, false, 'two processes never have the same folders')
  killed.kill('SIGKILL')
  await until('the orphan to end', () => !alive(pid), 5000)
  await started
  h.save('after\n')
  await until('the save', () => h.history().at(-1) === 'after')
})

if (process.argv[2] !== 'daemon') test('welcome head-changed frames coalesce into startup sync: unchanged projects fast-path and server advances still land', async t => {
  const h = await paper(t)
  // First start: publish the initial accepted head and mirror it locally.
  const first = daemon(t, h)
  await first.start()
  const rev1 = git(h.remote, 'for-each-ref', '--format=%(objectname)', 'refs/tlda/source/paper')
  first.part.post({ frame: { type: 'head-changed', project: 'paper', revision: rev1 } })
  await until('fetched ref synced', () => git(h.checkout, 'for-each-ref', '--format=%(objectname)', 'refs/tlda/fetched/paper') === rev1)
  await first.part.stop('restart test')

  // Second start: daemon-welcome immediately followed by head-changed for the unchanged revision.
  const second = daemon(t, h, {
    onWelcome: part => part.post({ frame: { type: 'head-changed', project: 'paper', revision: rev1 } }),
  })
  second.part.start()
  await until('paper watched after welcome', async () => {
    try { return (await second.local('project-source-status', {})).some(({ project }) => project === 'paper') } catch { return false }
  })
  // Give Phase 2 recovery time to complete (takes ~50ms) and confirm no spurious proposal was sent.
  await sleep(400)
  assert.equal(second.sent.filter(m => m.type === 'source-proposal-admit').length, 0, 'unchanged restart must not submit a proposal')
  assert.equal(git(h.checkout, 'rev-parse', 'refs/tlda/project/paper'), rev1)
  await second.part.stop('advance test')

  // Advance server head from another checkout while papers-process is down.
  const other = join(h.root, 'other')
  git(h.root, 'clone', '-q', h.checkout, other)
  git(other, 'checkout', '-q', 'tlda/paper')
  git(other, 'remote', 'add', 'tlda', h.remote)
  writeFileSync(join(other, 'main.tex'), 'from-server-while-down\n')
  git(other, 'add', 'main.tex')
  git(other, 'commit', '-qm', 'offline server edit')
  const { createGitProjectSync } = await import('./git-project-sync.mjs')
  const otherSync = createGitProjectSync({
    sourceDir: other,
    project: 'paper',
    daemonId: 'other:test',
    bindingId: 'other',
    remote: h.remote,
    documentRoots: ['main.tex'],
    onSubmitted: async ({ revision }) => {
      h.accept(revision)
      return { ok: true, submissionId: revision, state: 'accepted' }
    },
    log: { info() {}, warn() {} },
  })
  await otherSync.recover()
  const settled = await otherSync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(settled.ok, true)
  const rev2 = git(h.remote, 'for-each-ref', '--format=%(objectname)', 'refs/tlda/source/paper')
  assert.notEqual(rev2, rev1)

  // Third start: welcome + immediate head-changed with rev2 must fast-forward the checkout.
  const third = daemon(t, h, {
    onWelcome: part => part.post({ frame: { type: 'head-changed', project: 'paper', revision: rev2 } }),
  })
  third.part.start()
  await until('checkout fast-forwarded to rev2', () =>
    readFileSync(join(h.checkout, 'main.tex'), 'utf8') === 'from-server-while-down\n'
    && git(h.checkout, 'rev-parse', 'refs/tlda/project/paper') === rev2)
  assert.equal(readFileSync(join(h.checkout, 'main.tex'), 'utf8'), 'from-server-while-down\n')
  assert.equal(git(h.checkout, 'rev-parse', 'refs/tlda/project/paper'), rev2)
  await third.part.stop('done')
})
