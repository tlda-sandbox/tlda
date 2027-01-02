// The process for papers, run for real: its own process, real folders, real Git.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPapers } from './papers-client.mjs'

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
function paper(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-papers-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const remote = join(root, 'paper.git'), checkout = join(root, 'checkout')
  const global = join(root, 'gitconfig')
  writeFileSync(global, `[user]\n\tname = fixture\n\temail = fixture@example.test\n[init]\n\tdefaultBranch = main\n[url "${remote}"]\n\tinsteadOf = http://unused.test/git/paper\n`)
  const before = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = global
  t.after(() => { if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before })
  git(root, 'init', '-q', '--bare', remote)
  git(root, 'init', '-q', '-b', 'main', checkout)
  const save = text => writeFileSync(join(checkout, 'main.tex'), text)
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
  const history = () => accepted
  const settings = { bindingsFile: join(root, 'bindings.json'), daemonId: 'box:test', server: 'http://unused.test', token: null,
    envName: 'test', projectWorldsFile: join(root, 'worlds.json'), lockFile: join(root, 'papers.lock'), manager: { quietMs: 20 } }
  return { root, remote, checkout, save, accept, history, settings }
}

// The daemon's part, with a server that accepts what is proposed.
function daemon(t, h, { onSubmitted = async () => {}, resolveProposalActor = () => ({ actor: 'fleet:writer', consume: () => {} }), ...options } = {}) {
  const lines = []
  const log = Object.fromEntries(['info', 'warn', 'error'].map(level => [level, line => lines.push(`${level}: ${line}`)]))
  const projects = [{ name: 'paper', mainFile: 'main.tex' }]
  const papers = createPapers({
    settings: h.settings, log, restartMs: [50],
    onRestarted: () => { void papers.sync(projects) },
    callbacks: {
      resolveProposalActor,
      onProposalSubmitted: async event => {
        if (!h.accept(event.revision)) return { ok: true, submissionId: event.revision, state: 'killed', startedOnce: false, terminalReason: 'needs-rebase' }
        await onSubmitted(event)
        return { ok: true, submissionId: event.revision, state: 'accepted' }
      },
      onDocumentsDropped: () => {}, onSyncRefused: detail => lines.push(`refused: ${JSON.stringify(detail)}`), onSourceStartupWarning: () => {},
      addDocumentRoot: () => null, onSyncChanged: () => {}, onRemotePublishFailed: () => {},
    },
    ...options,
  })
  t.after(() => papers.closeAll())
  return { papers, lines, start: async () => {
    const linked = await papers.bindSource('paper', h.checkout, { documentRoots: ['main.tex'] })
    await papers.sync(projects)
    return linked
  } }
}

test('a save reaches the server through the process, and the daemon answers at once what it reads itself', async t => {
  const h = paper(t)
  const { papers, start } = daemon(t, h)
  assert.deepEqual(papers.boundProjectNames(), [])
  assert.equal((await start()).linked, true)
  // The link is written before the call has answered.
  assert.equal(papers.getSourceDir('paper'), h.checkout)
  assert.deepEqual(papers.sourceFileForAbsolutePath(join(h.checkout, 'main.tex')), { project: 'paper', file: 'main.tex' })
  assert.notEqual(papers.pid, process.pid)
  h.save('second\n')
  await until('the save', () => h.history().at(-1) === 'second')
  assert.match(git(h.remote, 'log', '-1', '--format=%B', 'refs/tlda/source/paper'), /fleet:writer/)
  // An operation here may hold the project and have that process work on it.
  const rebuilt = await papers.runInteractive(['paper'], () => papers.submit('paper', { forceRebuild: true }))
  assert.ok(rebuilt)
  await assert.rejects(papers.submit('unknown', {}), /unknown/)
  const { pid } = papers
  await papers.closeAll()
  assert.equal(alive(pid), false)
  await assert.rejects(papers.submit('paper'), error => error.code === 'ERR_PROCESS_GONE' && error.outcomeUnknown === false)
})

test('a save waits one second for the name of who made it, and then goes out without', async t => {
  const h = paper(t)
  let answer = () => ({ actor: 'fleet:writer', consume: () => {} })
  const { start } = daemon(t, h, { resolveProposalActor: request => answer(request) })
  await start()
  await until('the first version', () => h.history().length === 1)
  let asked = 0
  let reply
  answer = () => { asked++; return new Promise(resolve => { reply = resolve }) }
  const startedAt = Date.now()
  h.save('second\n')
  await until('the save', () => h.history().at(-1) === 'second')
  const took = Date.now() - startedAt
  assert.ok(took >= 1000 && took < 5000, `took ${took} ms`)
  const message = git(h.remote, 'log', '-1', '--format=%B', 'refs/tlda/source/paper')
  assert.match(message, /no-answer-from-daemon/)
  assert.doesNotMatch(message, /fleet:writer/)
  assert.equal(asked, 1)
  answer = () => ({ actor: 'fleet:writer', consume: () => {} })
  reply({ unknown: 'no-observed-edit' })
  await sleep(100)
  h.save('third\n')
  await until('the next', () => h.history().at(-1) === 'third')
  assert.match(git(h.remote, 'log', '-1', '--format=%B', 'refs/tlda/source/paper'), /fleet:writer/)
})

test('a save asks for each of its commits within one second, and settles only what was accepted', async t => {
  const h = paper(t)
  const settled = []
  let asked = 0
  const { start } = daemon(t, h, { resolveProposalActor: async () => {
    const question = ++asked
    await sleep(730)
    return { actor: 'fleet:writer', consume: revision => { settled.push([question, revision]) } }
  } })
  await start()
  await until('the first version', () => h.history().length === 1)
  await sleep(900)
  asked = 0
  settled.length = 0
  const startedAt = Date.now()
  h.save('second\n')
  await until('the save', () => h.history().at(-1) === 'second')
  assert.equal(asked, 2, 'two commits, two questions')
  const took = Date.now() - startedAt
  assert.ok(took < 1000 + 1200, `took ${took} ms`)
  // Its second question had no answer in time, so the revision names nobody
  // and settles nothing.
  await sleep(600)
  assert.deepEqual(settled, [])
  assert.match(git(h.remote, 'log', '-1', '--format=%B', 'refs/tlda/source/paper'), /no-answer-from-daemon/)
})

test('two saves across a restart of the process arrive, in order, and once', async t => {
  const h = paper(t)
  let hold = null
  const { papers, lines, start } = daemon(t, h, { onSubmitted: event => hold?.(event) })
  await start()
  // The server has taken A; the process dies before it hears so.
  let accepted
  const taken = new Promise(resolve => { accepted = resolve })
  hold = () => { accepted(); return new Promise(() => {}) }
  h.save('A\n')
  await taken
  hold = null
  const first = papers.pid
  process.kill(first, 'SIGKILL')
  await until('its end', () => !alive(first))
  h.save('B\n')
  await until('B', () => h.history().at(-1) === 'B')
  assert.notEqual(papers.pid, first)
  assert.deepEqual(h.history(), ['first', 'A', 'B'])
  assert.equal(readFileSync(join(h.checkout, 'main.tex'), 'utf8'), 'B\n')
  assert.equal(git(h.checkout, 'status', '--porcelain'), '')
  assert.ok(lines.some(line => /has exited \(SIGKILL\); starting another/.test(line)), lines.join('\n'))
  h.save('C\n')
  await until('C', () => h.history().at(-1) === 'C')
  assert.deepEqual(h.history(), ['first', 'A', 'B', 'C'])
})

test('a call under way when the process dies is unknown and not repeated; one made meanwhile waits for the next process', async t => {
  const h = paper(t)
  const { papers, start } = daemon(t, h)
  await start()
  let entered
  const inside = new Promise(resolve => { entered = resolve })
  let runs = 0
  const held = papers.runInteractive(['paper'], () => { runs++; entered(); return new Promise(() => {}) })
  await inside
  process.kill(papers.pid, 'SIGKILL')
  const error = await held.catch(e => e)
  assert.deepEqual([error.code, error.outcomeUnknown, runs], ['ERR_PROCESS_GONE', true, 1])
  assert.deepEqual(await papers.runInteractive(['paper'], () => 'done'), 'done')
})

test('a folder renamed, and a paper unlinked and linked again, while a save is on its way', async t => {
  const h = paper(t)
  let hold = null
  const { papers, start } = daemon(t, h, { onSubmitted: event => hold?.(event) })
  await start()
  await until('the first version', () => h.history().length === 1)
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
  const moving = papers.renameDirectory('paper', 'elsewhere').then(result => ({ result }), error => ({ error }))
  await sleep(200)
  first.release()
  let moved = await moving
  if (moved.error) {
    assert.match(moved.error.message, /busy/)
    assert.equal(papers.getSourceDir('paper'), h.checkout)
    moved = await until('the rename', () => papers.renameDirectory('paper', 'elsewhere').then(result => ({ result }), () => null))
  }
  const there = join(h.root, 'elsewhere')
  assert.equal(papers.getSourceDir('paper'), there)
  writeFileSync(join(there, 'main.tex'), 'B\n')
  await until('B', () => h.history().at(-1) === 'B')
  assert.deepEqual(h.history(), ['first', 'A', 'B'])

  // Unlinked with a save under way: its late answer does not bring the link back.
  const second = held()
  writeFileSync(join(there, 'main.tex'), 'C\n')
  await second.taken
  const unlinked = papers.runInteractive(['paper'], () => papers.unbindSource('paper', there))
  await sleep(200)
  second.release()
  assert.equal((await unlinked).unlinked, true)
  assert.equal(papers.getSourceDir('paper'), null)
  // A pass that was already waiting still runs once, as it always has.
  await sleep(1000)
  writeFileSync(join(there, 'main.tex'), 'D\n')
  await sleep(500)
  assert.equal(papers.getSourceDir('paper'), null)
  assert.deepEqual(h.history(), ['first', 'A', 'B', 'C'])
  await papers.bindSource('paper', there, { documentRoots: ['main.tex'] })
  await papers.sync([{ name: 'paper', mainFile: 'main.tex' }])
  await until('D', () => h.history().at(-1) === 'D')
  assert.deepEqual(h.history(), ['first', 'A', 'B', 'C', 'D'])
  assert.equal(readFileSync(join(there, 'main.tex'), 'utf8'), 'D\n')
})

test('a rename waits for what the daemon does with it, and has it undone when the rename fails', async t => {
  const h = paper(t)
  const { papers, start } = daemon(t, h)
  await start()
  await until('the first version', () => h.history().length === 1)
  const to = join(h.root, 'elsewhere')
  const rename = onMoved => until('an idle checkout', () => papers.renameDirectory('paper', 'elsewhere', { onMoved })
    .then(result => ({ result }), error => /busy/.test(error.message) ? null : { error }))

  const refused = await rename(async () => { await sleep(50); throw new Error('no room for the agents') })
  assert.match(refused.error.message, /no room for the agents/)
  assert.equal(papers.getSourceDir('paper'), h.checkout)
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
  const done = await rename(async () => { await sleep(50); seen = [existsSync(to), papers.getSourceDir('paper')]; return () => {} })
  assert.equal(done.result.sourceDir, to)
  assert.deepEqual(seen, [true, h.checkout])
  assert.equal(papers.getSourceDir('paper'), to)
})

if (process.argv[2] === 'daemon') {
  // Run by the test below: a daemon that is then killed.
  const papers = createPapers({ settings: JSON.parse(process.argv[3]), callbacks: {}, log: { info() {}, warn() {}, error() {} } })
  await papers.watchedProjects()
  process.send({ pid: papers.pid })
  setInterval(() => {}, 1000)
} else test('the process ends with its daemon, and the next one waits until it has', async t => {
  const h = paper(t)
  const killed = fork(fileURLToPath(import.meta.url), ['daemon', JSON.stringify(h.settings)], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const { pid } = await new Promise(resolve => killed.once('message', resolve))
  assert.ok(alive(pid))
  const { papers, start } = daemon(t, h)
  const waiting = papers.watchedProjects()
  assert.equal(await Promise.race([waiting.then(() => 'answered'), sleep(700).then(() => 'waiting')]), 'waiting', 'two processes never have the same folders')
  killed.kill('SIGKILL')
  await until('the orphan to end', () => !alive(pid), 5000)
  assert.deepEqual(await waiting, [])
  await start()
  h.save('after\n')
  await until('the save', () => h.history().at(-1) === 'after')
})
