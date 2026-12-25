// A person's save can start after the server accepts an agent's commit and
// before the room's checkout has fetched it. Measured 2026-12-25 with an agent
// saving again and again: Git answered "Not a valid commit name", the editor
// held everything typed afterwards, and opening the page again did not help.
//
// The server, the agent and the room each have their own Git store here. A test
// that shares one cannot see this, because no commit is ever missing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }
const HEAD_REF = 'refs/tlda/source/paper'
const ORIGINAL = '# Paper\n\nFirst sentence.\n\nMiddle.\n\nLast sentence.\n'
const PERSON = 'First sentence, as the person typed it.'
const AGENT = 'Last sentence, as the agent wrote it.'

async function setup(t, { pushDelayMs = 60_000 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-race-'))
  const working = join(root, 'paper', '.source-room', 'working')
  const server = join(root, 'server.git')
  const agent = join(root, 'agent')
  const git = async (cwd, ...args) => (await execFile('git', args, { cwd, encoding: 'utf8' })).stdout.trimEnd()
  mkdirSync(agent); mkdirSync(working, { recursive: true })
  await git(root, 'init', '-q', '--bare', server)
  for (const dir of [agent, working]) {
    await git(dir, 'init', '-q', '-b', 'tlda/paper')
    await git(dir, 'config', 'user.name', 'test author')
    await git(dir, 'config', 'user.email', 'author@example.test')
  }
  // One accepted revision: the inputs, and the source commit that names them.
  const commit = async (files, parents) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(agent, name), text)
    await git(agent, 'add', '.')
    const tree = await git(agent, 'write-tree')
    const flags = parents.flatMap(parent => ['-p', parent])
    const inputs = await git(agent, 'commit-tree', tree, ...flags, '-m', 'Inputs')
    return git(agent, 'commit-tree', tree, ...flags, '-p', inputs, '-m', `Source\n\n${buildTreeMessageBody(inputs)}`)
  }
  const ctx = { root, server, working, git, proposals: [], published: 0, accepted: null }
  const push = async revision => { await git(agent, 'push', '-q', server, `${revision}:${HEAD_REF}`); ctx.accepted = revision }
  await push(await commit({ 'doc.qmd': ORIGINAL, 'notes.qmd': 'Notes.\n' }, []))
  await git(working, 'fetch', '-q', server, HEAD_REF)
  await git(working, 'reset', '-q', '--hard', ctx.accepted)

  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'source-room:paper', server: 'http://unused.test',
    remoteUrlFor: () => server, preserveAcceptedBuildTree: true, automaticEdits: false,
    recoveryOperation: 'edit', log: quiet,
    onProposalSubmitted: async event => {
      ctx.proposals.push(event.revision)
      if (ctx.waiting) return
      await git(root, '--git-dir', server, 'update-ref', HEAD_REF, event.revision)
      ctx.accepted = event.revision
    },
  })
  const repository = {
    head: async () => ctx.accepted,
    isAncestor: (older, newer) => git(root, '--git-dir', server, 'merge-base', '--is-ancestor', older, newer).then(() => true, () => false),
    readManifest: async revision => (await git(root, '--git-dir', server, 'ls-tree', '-r', revision)).split('\n').map(line => {
      const [header, path] = line.split('\t')
      const [mode, , sha256] = header.split(' ')
      return { path, mode, sha256 }
    }),
    readBlobBytes: async sha => (await execFile('git', ['--git-dir', server, 'cat-file', '-p', sha], { encoding: 'buffer' })).stdout,
  }
  let publication = Promise.resolve()
  const options = {
    projectDir: project => join(root, project),
    readProject: async name => ({ name, documentRoots: [{ path: 'doc.qmd', format: 'qmd' }, { path: 'notes.qmd', format: 'qmd' }] }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => repository, listRevisionLifecycles: () => [] }),
    serializedPublication: (_project, operation) => {
      const result = publication.then(operation)
      publication = result.catch(() => {})
      return result
    },
    readClientSourceManifest: async () => ['doc.qmd', 'notes.qmd'],
    gitSyncManagerForProject: () => manager, pushDelayMs, log: quiet,
  }
  const start = async () => {
    ctx.daemon = createSourceRoomDaemon(options)
    ctx.open = async file => {
      const frames = []
      const socket = Object.assign(new EventEmitter(), { readyState: 1, close() {}, send: value => frames.push(JSON.parse(value)) })
      await ctx.daemon.handleSocket('paper', file, socket)
      return { room: await ctx.daemon.getRoom('paper', file), frames }
    }
    Object.assign(ctx, await ctx.open('doc.qmd'))
  }
  await start()
  t.after(async () => { ctx.daemon.closeAll(); await manager.closeAll(); rmSync(root, { recursive: true, force: true }) })
  ctx.reopen = async () => { ctx.daemon.closeAll(); await start() }
  ctx.type = (from, to, room = ctx.room) => room.ydoc.transact(() => {
    const at = room.ytext.toString().indexOf(from)
    assert.ok(at >= 0, `the editor has “${from}”`)
    room.ytext.delete(at, from.length); room.ytext.insert(at, to)
  })
  ctx.save = async (room = ctx.room) => { room.flushWanted = true; await ctx.daemon.flushRoom(room) }
  ctx.source = async (file = 'doc.qmd') => `${await git(root, '--git-dir', server, 'show', `${ctx.accepted}:${file}`)}\n`
  // The server accepts the agent's commit. Nobody has told the room yet.
  ctx.agentSaves = async change => {
    await git(agent, 'fetch', '-q', server, HEAD_REF)
    const files = {}
    for (const file of ['doc.qmd', 'notes.qmd']) files[file] = await ctx.source(file)
    const revision = await commit(change(files), [ctx.accepted])
    await push(revision)
    await assert.rejects(git(working, 'cat-file', '-e', revision), 'the room has not fetched this commit')
    return revision
  }
  ctx.told = () => ctx.daemon.headChanged('paper', ctx.accepted)
  return ctx
}

const agentLastLine = files => ({ ...files, 'doc.qmd': files['doc.qmd'].replace('Last sentence.', AGENT) })

test('a save that starts before the room hears of an agent\'s commit keeps both writers\' text', async t => {
  const ctx = await setup(t)
  const both = ORIGINAL.replace('First sentence.', PERSON).replace('Last sentence.', AGENT)
  // The person's first save is accepted, so the checkout stands on their commit.
  ctx.type('Middle.', 'Middle, saved earlier.')
  await ctx.save()
  await ctx.told()
  ctx.type('First sentence.', PERSON)
  const agent = await ctx.agentSaves(agentLastLine)
  await ctx.save()
  const wanted = both.replace('Middle.', 'Middle, saved earlier.')
  assert.equal(ctx.room.writeError, null)
  assert.equal(ctx.room.blocked, false)
  assert.equal(ctx.room.ytext.toString(), wanted, 'the editor shows both')
  assert.equal(await ctx.source(), wanted, 'the source has both, once')
  assert.equal(await ctx.git(ctx.root, '--git-dir', ctx.server, 'merge-base', agent, ctx.accepted), agent, 'the save follows the agent\'s commit')
  await ctx.told()
  assert.equal(ctx.room.ytext.toString(), wanted)
  ctx.type(PERSON, `${PERSON} And more.`)
  await ctx.save()
  assert.equal(await ctx.source(), wanted.replace(PERSON, `${PERSON} And more.`), 'the next save goes through too')
})

test('the same line changed by both is held as a conflict, and nothing overwrites the agent', async t => {
  const ctx = await setup(t)
  ctx.type('Middle.', 'Middle, saved earlier.')
  await ctx.save()
  await ctx.told()
  ctx.type('First sentence.', PERSON)
  const mine = ctx.room.ytext.toString()
  const agent = await ctx.agentSaves(files => ({ ...files, 'doc.qmd': files['doc.qmd'].replace('First sentence.', 'First sentence, as the agent wrote it.') }))
  await ctx.save()
  await ctx.told()
  await ctx.save()
  assert.equal(ctx.room.blocked, true)
  assert.equal(ctx.room.writeError, null, 'it is a conflict to choose, not an error')
  assert.equal(ctx.frames.at(-1).status, 'conflict', 'and the person is told')
  assert.equal(ctx.room.ytext.toString(), mine, 'the person\'s text is still in the editor')
  assert.equal(ctx.accepted, agent, 'the agent\'s text is still the accepted source')
})

test('another open file is brought up to date by the same catch-up', async t => {
  const ctx = await setup(t)
  const notes = await ctx.open('notes.qmd')
  ctx.type('First sentence.', PERSON)
  await ctx.agentSaves(files => ({ ...files, 'notes.qmd': 'Notes, by the agent.\n' }))
  await ctx.save()
  assert.equal(notes.room.ytext.toString(), 'Notes, by the agent.\n')
  ctx.type('by the agent.', 'by the agent and the person.', notes.room)
  await ctx.save(notes.room)
  await ctx.told()
  for (const { room } of [ctx, notes]) assert.deepEqual([room.blocked, room.writeError], [false, null])
  assert.equal(await ctx.source('notes.qmd'), 'Notes, by the agent and the person.\n')
  assert.equal(await ctx.source(), ORIGINAL.replace('First sentence.', PERSON))
})

test('an accepted write through the server does not keep later commits from an untouched editor', async t => {
  const ctx = await setup(t)
  const notes = await ctx.open('notes.qmd')
  const written = await ctx.daemon.submitFiles('paper', { expectedRevision: ctx.accepted, editedBy: 'agent', files: [{ path: 'doc.qmd', content: ORIGINAL.replace('Middle.', 'Middle, by the agent.') }] })
  assert.equal(written.status, 202, JSON.stringify(written.body))
  await ctx.told()
  // Text waiting in another file keeps the checkout from moving forward.
  ctx.type('Notes.', 'Notes, not sent yet.', notes.room)
  await ctx.agentSaves(agentLastLine)
  await ctx.told()
  assert.equal(ctx.room.ytext.toString(), await ctx.source())
  assert.equal(ctx.room.blocked, false, 'nobody typed here, so there is no conflict')
  assert.equal(notes.room.ytext.toString(), 'Notes, not sent yet.\n')
})

// A person's own checkout moves refs/tlda/project/<p> onto an accepted revision
// that merges without changing anything. If the room's checkout ever did, a
// write still waiting there would read as accepted and the editor would go back
// to the text before it.
for (const [what, change] of [
  ['that changes nothing', files => files],
  ['of another file', files => ({ ...files, 'notes.qmd': 'Notes, by another agent.\n' })],
]) test(`a write still waiting to be accepted stays in the editor through an accepted commit ${what}`, async t => {
  const ctx = await setup(t)
  const wanted = ORIGINAL.replace('Middle.', 'Middle, by the agent.')
  ctx.waiting = true
  const written = await ctx.daemon.submitFiles('paper', { expectedRevision: ctx.accepted, editedBy: 'agent', files: [{ path: 'doc.qmd', content: wanted }] })
  assert.equal(written.status, 202, JSON.stringify(written.body))
  const [proposal] = ctx.proposals
  await ctx.agentSaves(change)
  await ctx.told()
  assert.equal(ctx.room.ytext.toString(), wanted)
  assert.equal(await ctx.source(), ORIGINAL, 'the write has not been accepted')
  assert.equal(await ctx.git(ctx.working, 'rev-parse', 'refs/tlda/project/paper'), proposal, 'the checkout still names the waiting write')
})

test('a fetch that fails is tried again, and the text then goes through', async t => {
  const ctx = await setup(t, { pushDelayMs: 40 })
  ctx.type('First sentence.', PERSON)
  await ctx.agentSaves(agentLastLine)
  await ctx.git(ctx.working, 'config', 'url./nowhere/.insteadOf', ctx.server)
  await ctx.save()
  assert.equal(ctx.proposals.length, 0)
  assert.equal(ctx.room.blocked, false, 'a failed fetch does not hold the editor')
  assert.equal(ctx.frames.at(-1).status, 'waiting')
  await ctx.git(ctx.working, 'config', '--unset', 'url./nowhere/.insteadOf')
  const wanted = ORIGINAL.replace('First sentence.', PERSON).replace('Last sentence.', AGENT)
  for (let i = 0; i < 200 && await ctx.source() !== wanted; i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await ctx.source(), wanted, 'without another keystroke')
})

for (const sameLine of [false, true]) test(`an editor this already stuck recovers when it is opened${sameLine ? ', and a real conflict stays one' : ' with all its text'}`, async t => {
  const ctx = await setup(t)
  ctx.type('First sentence.', PERSON)
  const agent = await ctx.agentSaves(sameLine
    ? files => ({ ...files, 'doc.qmd': files['doc.qmd'].replace('First sentence.', 'First sentence, as the agent wrote it.') })
    : agentLastLine)
  // The state the fault left on disk, with typing after it.
  Object.assign(ctx.room, {
    writeError: `Command failed: git merge-base --is-ancestor ${agent} ${await ctx.git(ctx.working, 'rev-parse', 'HEAD')}\nfatal: Not a valid commit name ${agent}\n`,
    writeErrorKind: 'integrity', blocked: true, submission: null,
  })
  ctx.type('Middle.', 'Middle, typed while stuck.')
  const mine = ctx.room.ytext.toString()
  const disk = readFileSync(join(ctx.working, 'doc.qmd'), 'utf8')
  assert.notEqual(disk, mine, 'typing while stuck never reached the working file')
  await ctx.reopen()
  assert.equal(ctx.room.writeError, null)
  assert.equal(ctx.room.blocked, sameLine)
  assert.equal(ctx.proposals.length, 0, 'opening the page publishes nothing by itself')
  const wanted = sameLine ? mine : mine.replace('Last sentence.', AGENT)
  assert.equal(ctx.room.ytext.toString(), wanted)
  assert.equal(ctx.frames.at(-1).status, sameLine ? 'conflict' : 'waiting', 'the editor says its text is not published yet')
  const kept = readdirSync(join(ctx.root, 'paper', '.source-room')).filter(name => name.startsWith('working-preserved-'))
  assert.equal(kept.length, 1)
  assert.equal(readFileSync(join(ctx.root, 'paper', '.source-room', kept[0], 'doc.qmd'), 'utf8'), disk, 'the earlier working file is kept')
  await ctx.save()
  assert.equal(await ctx.source(), sameLine ? ORIGINAL.replace('First sentence.', 'First sentence, as the agent wrote it.') : wanted)
})
