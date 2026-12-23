import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Y from 'yjs'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { buildTreeMessageBody, documentRootsMessageBody, parseBuildTreeTrailer, parseDocumentRootsTrailer } from '../../shared/build-tree-trailers.mjs'
import { parseGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'
import { humanLines } from './prose-review.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

async function setup(t, { pushDelayMs = 60_000, resolveEditorActor } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-manager-hold-'))
  const working = join(root, 'paper', '.source-room', 'working')
  const remote = join(root, 'remote.git')
  mkdirSync(working, { recursive: true })
  const git = async (...args) => (await execFile('git', args, { cwd: working, encoding: 'utf8' })).stdout.trimEnd()
  const remoteGit = async (...args) => (await execFile('git', ['--git-dir', remote, ...args], { encoding: 'utf8' })).stdout.trimEnd()
  await git('init', '--bare', remote)
  await git('init', '-b', 'tlda/paper')
  await git('config', 'user.name', 'test author')
  await git('config', 'user.email', 'author@example.test')
  const original = '# Paper\n\nOriginal sentence.\n\n{{< include part.qmd >}}\n'
  const roots = ['doc.qmd', 'target.md']
  writeFileSync(join(working, 'doc.qmd'), original)
  writeFileSync(join(working, 'part.qmd'), 'Original include.\n')
  writeFileSync(join(working, 'target.md'), '# Notes\n')
  writeFileSync(join(working, 'theme.scss'), 'body { color: black; }\n')
  await git('add', '.')
  await git('commit', '-qm', 'Initial inputs')
  const full = await git('rev-parse', 'HEAD')
  await git('rm', '--cached', 'theme.scss')
  const sourceTree = await git('write-tree')
  const base = await git('commit-tree', sourceTree, '-p', full, '-m', `Initial source\n\n${buildTreeMessageBody(full)}\n${documentRootsMessageBody(roots)}`)
  await git('push', remote, `${base}:refs/tlda/source/paper`)
  await git('reset', '--hard', base)
  let accepted = base
  const proposals = []
  let duringSubmission = null
  let acceptProposals = true
  let daemon
  let documentRoots = [{ path: 'doc.qmd', format: 'qmd' }]
  const makeManager = () => createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'source-room-test', server: 'http://unused.test',
    remoteUrlFor: () => remote, preserveAcceptedBuildTree: true, automaticEdits: false,
    recoveryOperation: 'edit', log: quiet,
    onProposalSubmitted: async event => {
      duringSubmission?.()
      proposals.push(event.revision)
      if (acceptProposals) {
        await remoteGit('update-ref', 'refs/tlda/source/paper', event.revision)
        accepted = event.revision
      }
    },
  })
  let manager = makeManager()
  const repository = {
    head: async () => accepted,
    readManifest: async revision => (await git('ls-tree', '-r', revision)).split('\n').map(line => {
      const [header, path] = line.split('\t')
      const [mode, , sha256] = header.split(' ')
      return { path, mode, sha256 }
    }),
    readBlobBytes: async sha => (await execFile('git', ['cat-file', '-p', sha], { cwd: working, encoding: 'buffer' })).stdout,
  }
  let publication = Promise.resolve()
  daemon = createSourceRoomDaemon({
    resolveEditorActor,
    projectDir: project => join(root, project), readProject: async name => ({ name, mainFile: 'doc.qmd', documentRoots }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => repository }),
    serializedPublication: (_project, operation) => {
      const result = publication.then(operation)
      publication = result.catch(() => {})
      return result
    },
    readClientSourceManifest: async () => ['doc.qmd', 'part.qmd'],
    gitSyncManagerForProject: () => manager, pushDelayMs, log: quiet,
  })
  t.after(async () => { daemon.closeAll(); await manager.closeAll(); rmSync(root, { recursive: true, force: true }) })
  return {
    root, working, remote, git, remoteGit, original, base, full, roots, daemon, proposals,
    get accepted() { return accepted },
    set accepted(value) { accepted = value },
    get manager() { return manager },
    set manager(value) { manager = value },
    set duringSubmission(value) { duringSubmission = value },
    set acceptProposals(value) { acceptProposals = value },
    set documentRoots(value) { documentRoots = value },
    makeManager,
  }
}

test('a deletion-only browser edit retains its writer through retry and reaches Review', async t => {
  const lookups = []
  const ctx = await setup(t, {
    pushDelayMs: 1000,
    resolveEditorActor: id => {
      lookups.push(id)
      return lookups.length === 1 || id === 'fleet:coauthor' ? id : null
    },
  })
  const { daemon, remote, remoteGit } = ctx
  const socket = new EventEmitter()
  let snapshot
  socket.readyState = 1
  socket.send = message => {
    const frame = JSON.parse(message)
    if (frame.type === 'sync') snapshot = frame.update
  }
  socket.close = () => { socket.readyState = 3 }
  await daemon.handleSocket('paper', 'doc.qmd', socket)
  const client = new Y.Doc()
  t.after(() => client.destroy())
  Y.applyUpdate(client, Buffer.from(snapshot, 'base64'))
  const source = client.getText('source')
  const vector = Y.encodeStateVector(client)
  const removed = 'Original '
  source.delete(source.toString().indexOf(removed), removed.length)
  assert.deepEqual(Y.encodeStateVector(client), vector, 'the deletion alone leaves the vector unchanged')
  const sendUpdate = (base, editedBy) => socket.emit('message', JSON.stringify({
    type: 'update', update: Buffer.from(Y.encodeStateAsUpdate(client, base)).toString('base64'), editedBy,
  }))
  sendUpdate(vector, 'fleet:writer')
  const room = await daemon.getRoom('paper', 'doc.qmd')
  const coauthor = new EventEmitter()
  const coauthorDoc = new Y.Doc()
  t.after(() => coauthorDoc.destroy())
  coauthor.readyState = 1
  coauthor.send = message => {
    const frame = JSON.parse(message)
    if (frame.update) Y.applyUpdate(coauthorDoc, Buffer.from(frame.update, 'base64'))
  }
  coauthor.close = () => { coauthor.readyState = 3 }
  await daemon.handleSocket('paper', 'doc.qmd', coauthor)
  const hook = join(remote, 'hooks', 'pre-receive')
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  await daemon.flushRoom(room)
  assert.equal(room.submission.state, 'retry_wait')
  assert.equal(ctx.accepted, ctx.base)
  rmSync(hook)
  coauthor.emit('message', JSON.stringify({ type: 'flush', editedBy: 'fleet:coauthor' }))
  const deadline = Date.now() + 20_000
  while (ctx.accepted === ctx.base && Date.now() < deadline) await pause(100)
  const humanRevision = ctx.accepted
  assert.notEqual(humanRevision, ctx.base, 'the failed edit was retried and admitted')
  assert.equal(parseActorTrailers(await remoteGit('log', '-1', '--format=%B', humanRevision)).actor, 'fleet:writer')
  assert.deepEqual(lookups, ['fleet:writer'], 'retry keeps the actor resolved for the immutable snapshot')
  const humans = new Set(['fleet:writer', 'fleet:coauthor'])
  const fleet = { getAgentsByIds: ids => ids.map(id => ({ id, human: humans.has(id) })) }
  assert.deepEqual([...await humanLines(remote, humanRevision, 'doc.qmd', fleet)], [3])
  await daemon.headChanged('paper', humanRevision)

  source.insert(source.length, '\nUnsigned paragraph.\n')
  sendUpdate(vector, null)
  await daemon.flushRoom(room)
  assert.notEqual(ctx.accepted, humanRevision)
  const unsigned = parseActorTrailers(await remoteGit('log', '-1', '--format=%B', ctx.accepted))
  assert.equal(unsigned.actor, null)
  assert.equal(unsigned.unknown, 'browser-actor-unwired')
  assert.deepEqual([...await humanLines(remote, ctx.accepted, 'doc.qmd', fleet)], [3])
  await daemon.headChanged('paper', ctx.accepted)

  let before = Y.encodeStateVector(client)
  source.insert(source.length, '\nAgent contribution.\n')
  sendUpdate(before, 'fleet:agent')
  before = Y.encodeStateVector(client)
  source.insert(source.length, '\nHuman contribution.\n')
  sendUpdate(before, 'fleet:writer')
  await daemon.flushRoom(room)
  const mixed = parseActorTrailers(await remoteGit('log', '-1', '--format=%B', ctx.accepted))
  assert.equal(mixed.actor, null)
  assert.equal(mixed.unknown, 'mixed-editors')
  assert.deepEqual([...await humanLines(remote, ctx.accepted, 'doc.qmd', fleet)], [3])
  await daemon.headChanged('paper', ctx.accepted)

  const coauthorVector = Y.encodeStateVector(coauthorDoc)
  const coauthorText = coauthorDoc.getText('source')
  coauthorText.insert(coauthorText.length, '\nCoauthor contribution.\n')
  coauthor.emit('message', JSON.stringify({ type: 'update', editedBy: 'fleet:coauthor',
    update: Buffer.from(Y.encodeStateAsUpdate(coauthorDoc, coauthorVector)).toString('base64') }))
  socket.emit('message', JSON.stringify({ type: 'flush', editedBy: 'fleet:writer' }))
  await daemon.flushRoom(room)
  const coauthorSave = parseActorTrailers(await remoteGit('log', '-1', '--format=%B', ctx.accepted))
  assert.equal(coauthorSave.actor, 'fleet:coauthor')
  const lines = coauthorText.toString().split('\n')
  const protectedLines = await humanLines(remote, ctx.accepted, 'doc.qmd', fleet)
  assert.deepEqual([...protectedLines].filter(line => lines[line - 1]?.trim()), [3, lines.indexOf('Coauthor contribution.') + 1])
})

for (const phase of ['submitting', 'queued']) {
  test(`the next save credits the editor who typed while the first save was ${phase}`, async t => {
    const ctx = await setup(t)
    const { daemon, remoteGit, proposals } = ctx
    ctx.acceptProposals = false
    async function connect(editedBy) {
      const socket = new EventEmitter()
      const client = new Y.Doc()
      t.after(() => client.destroy())
      socket.readyState = 1
      socket.close = () => { socket.readyState = 3 }
      socket.send = data => {
        const frame = JSON.parse(data)
        if (frame.update) Y.applyUpdate(client, Buffer.from(frame.update, 'base64'))
      }
      await daemon.handleSocket('paper', 'part.qmd', socket)
      return text => {
        const vector = Y.encodeStateVector(client)
        const source = client.getText('source')
        source.insert(source.length, text)
        socket.emit('message', JSON.stringify({ type: 'update', editedBy,
          update: Buffer.from(Y.encodeStateAsUpdate(client, vector)).toString('base64') }))
      }
    }
    const editA = await connect('fleet:editor-a')
    const editB = await connect('fleet:editor-b')
    const room = await daemon.getRoom('paper', 'part.qmd')
    editA('\nFirst writer.\n')
    if (phase === 'submitting') ctx.duringSubmission = () => {
      ctx.duringSubmission = null
      editB('\nSecond writer.\n')
    }
    await daemon.flushRoom(room)
    if (phase === 'queued') editB('\nSecond writer.\n')
    const [first] = proposals
    assert.equal(parseActorTrailers(await remoteGit('log', '-1', '--format=%B', first)).actor, 'fleet:editor-a')
    assert.doesNotMatch(await remoteGit('show', `${first}:part.qmd`), /Second writer/)
    assert.match(room.ytext.toString(), /Second writer/)
    ctx.accepted = first
    await remoteGit('update-ref', 'refs/tlda/source/paper', first)
    await daemon.headChanged('paper', first)
    ctx.acceptProposals = true
    await daemon.flushRoom(room)
    const second = proposals.at(-1)
    assert.notEqual(second, first)
    assert.match(await remoteGit('show', `${second}:part.qmd`), /First writer\.[\s\S]*Second writer\./)
    assert.equal(parseActorTrailers(await remoteGit('log', '-1', '--format=%B', second)).actor, 'fleet:editor-b')
  })
}

test('an accepted-only submission leaves an unrelated pending room draft private', async t => {
  const ctx = await setup(t)
  const { daemon, git, remoteGit, original, base, full, roots, working, proposals } = ctx
  const room = await daemon.getRoom('paper', 'doc.qmd')
  const draft = original.replace('Original sentence.', 'Private room draft.')
  room.ydoc.transact(() => { room.ytext.delete(0, room.ytext.length); room.ytext.insert(0, draft) })
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), draft)
  const head = await git('rev-parse', 'HEAD')
  const index = await git('ls-files', '--stage')
  const draftBlob = await git('hash-object', 'doc.qmd')
  const revised = 'Revised include.\n'
  const result = await daemon.submitFiles('paper', {
    expectedRevision: base,
    files: [{ path: 'part.qmd', content: revised }],
  }, { acceptedOnly: true })
  assert.equal(result.status, 202, JSON.stringify(result.body))
  assert.deepEqual(proposals, [result.body.revision])
  const proposal = ctx.accepted
  assert.equal(await remoteGit('diff', '--name-only', base, proposal), 'part.qmd')
  const message = await remoteGit('log', '-1', '--format=%B', proposal)
  const inputs = parseBuildTreeTrailer(message)
  assert.equal(await remoteGit('diff', '--name-only', full, inputs), 'part.qmd')
  assert.equal(await remoteGit('show', `${proposal}:part.qmd`), revised.trimEnd())
  assert.deepEqual(parseGuardedSourcePinTrailer(message), { present: true, pin: base })
  assert.deepEqual(parseDocumentRootsTrailer(message), roots)
  await remoteGit('merge-base', '--is-ancestor', base, proposal)
  await assert.rejects(remoteGit('cat-file', '-e', draftBlob), error => error.code === 1)
  await assert.rejects(git('cat-file', '-e', draftBlob), error => error.code === 1)
  assert.equal(await git('rev-parse', 'HEAD'), head)
  assert.equal(await git('ls-files', '--stage'), index)
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), draft)
  await daemon.headChanged('paper', proposal)
  assert.equal(room.ytext.toString(), draft)
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), draft)
  assert.equal(proposals.length, 1)
})

test('an accepted-only submission keeps a blocked room and its unrelated committed change', async t => {
  const ctx = await setup(t)
  const { daemon, git, remoteGit, original, base, full, roots, working, remote, proposals } = ctx
  const room = await daemon.getRoom('paper', 'doc.qmd')
  const draft = original.replace('Original sentence.', 'Blocked room draft.')
  const acceptedText = original.replace('Original sentence.', 'Accepted native sentence.')
  writeFileSync(join(working, 'doc.qmd'), acceptedText)
  await git('add', 'doc.qmd')
  const tree = await git('write-tree')
  const inputs = await git('commit-tree', tree, '-p', full, '-m', 'Native inputs')
  const incoming = await git('commit-tree', tree, '-p', base, '-p', inputs, '-m', `Native source\n\n${buildTreeMessageBody(inputs)}\n${documentRootsMessageBody(roots)}`)
  await git('reset', '-q', '--mixed', base)
  room.ydoc.transact(() => { room.ytext.delete(0, room.ytext.length); room.ytext.insert(0, draft) })
  await git('push', remote, `${incoming}:refs/tlda/source/paper`)
  ctx.accepted = incoming
  await daemon.headChanged('paper', incoming)
  assert.equal(room.blocked, true)

  writeFileSync(join(working, 'part.qmd'), 'Unrelated committed room change.\n')
  await git('add', 'part.qmd')
  await git('commit', '-qm', 'Room-only change')
  const localHead = await git('rev-parse', 'HEAD')
  const index = await git('ls-files', '--stage')
  const path = 'target.md'
  const payload = { files: [{ path, content: '# Revised note\n' }], editedBy: 'fleet:check-author' }
  const stale = await daemon.submitFiles('paper', { ...payload, expectedRevision: base }, { acceptedOnly: true })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.status, 'stale-base')
  assert.equal(stale.body.sourceRevision, incoming)
  assert.deepEqual(proposals, [])
  const result = await daemon.submitFiles('paper', { ...payload, expectedRevision: incoming }, { acceptedOnly: true })
  assert.equal(result.status, 202, JSON.stringify(result.body))
  const proposal = ctx.accepted
  assert.deepEqual(proposals, [proposal])
  const message = await remoteGit('log', '-1', '--format=%B', proposal)
  assert.match(message, /^Tlda-Actor: fleet:check-author$/m)
  assert.deepEqual(parseGuardedSourcePinTrailer(message), { present: true, pin: incoming })
  assert.deepEqual(parseDocumentRootsTrailer(message), roots)
  assert.equal(await remoteGit('diff', '--name-only', incoming, proposal), path)
  assert.equal(await remoteGit('diff', '--name-only', inputs, parseBuildTreeTrailer(message)), path)
  await assert.rejects(remoteGit('cat-file', '-e', localHead), error => error.code === 1)
  assert.equal(await git('rev-parse', 'HEAD'), localHead)
  assert.equal(await git('ls-files', '--stage'), index)
  await daemon.headChanged('paper', proposal)
  assert.equal(room.ytext.toString(), draft)
  assert.equal(room.blocked, true)
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), draft)
  assert.equal(readFileSync(join(working, 'part.qmd'), 'utf8'), 'Unrelated committed room change.\n')
  assert.deepEqual(proposals, [proposal])
})

test('real room manager never publishes a held file through watch, index, startup, mirror or a healthy save', async t => {
  const ctx = await setup(t)
  const { root, working, remote, git, remoteGit, original, base, full, daemon, proposals, makeManager } = ctx
  const room = await daemon.getRoom('paper', 'doc.qmd')
  const healthy = await daemon.getRoom('paper', 'part.qmd')
  const draft = original.replace('Original sentence.', 'Browser draft.')
  room.ydoc.transact(() => { room.ytext.delete(0, room.ytext.length); room.ytext.insert(0, draft) })
  const incomingText = original.replace('Original sentence.', 'Incoming native sentence.')
  // Build an actual competing Git revision without materializing it over the draft.
  const incomingFile = join(root, 'incoming.qmd')
  writeFileSync(incomingFile, incomingText)
  const blob = await git('hash-object', '-w', incomingFile)
  const index = join(root, 'incoming.index')
  const indexedGit = async (...args) => (await execFile('git', args, { cwd: working, env: { ...process.env, GIT_INDEX_FILE: index }, encoding: 'utf8' })).stdout.trim()
  await indexedGit('read-tree', base)
  await indexedGit('update-index', '--cacheinfo', `100644,${blob},doc.qmd`)
  const tree = await indexedGit('write-tree')
  const incomingInputs = await git('commit-tree', tree, '-p', full, '-m', 'Native inputs')
  const incoming = await git('commit-tree', tree, '-p', base, '-p', incomingInputs, '-m', `Native source\n\n${buildTreeMessageBody(incomingInputs)}`)
  await git('push', remote, `${incoming}:refs/tlda/source/paper`)
  ctx.accepted = incoming
  await daemon.headChanged('paper', incoming)
  assert.equal(room.blocked, true)
  room.ydoc.transact(() => room.ytext.insert(room.ytext.length, 'Continued held typing.\n'))
  await git('add', 'doc.qmd')
  await ctx.manager.closeAll()
  ctx.manager = makeManager()
  await ctx.manager.sync([{ name: 'paper', mainFile: 'doc.qmd' }])
  await ctx.manager.headChanged('paper', incoming)
  await pause(1000)
  assert.equal(ctx.accepted, incoming, 'draft persistence, staging, startup and mirroring cannot publish a held choice')
  assert.equal(proposals.length, 0)
  const heldText = room.ytext.toString()
  healthy.ydoc.transact(() => healthy.ytext.insert(healthy.ytext.length, 'Healthy edit.\n'))
  ctx.duringSubmission = () => {
    healthy.ydoc.transact(() => healthy.ytext.insert(healthy.ytext.length, 'Typing while Git submits.\n'))
    ctx.duringSubmission = null
  }
  await daemon.flushRoom(healthy)
  assert.equal(proposals.length, 1, 'a healthy file still submits through the actual manager')
  assert.equal(await git('show', `${ctx.accepted}:doc.qmd`), incomingText.trimEnd())
  const healthyInputs = parseBuildTreeTrailer(await git('log', '-1', '--format=%B', ctx.accepted))
  assert.equal(await git('show', `${healthyInputs}:doc.qmd`), incomingText.trimEnd(), 'build inputs cannot contain the held draft either')
  assert.equal(room.ytext.toString(), heldText)
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), heldText)
  assert.equal(room.blocked, true)
  assert.equal(readFileSync(join(working, 'part.qmd'), 'utf8'), healthy.ytext.toString(), 'snapshot publication cannot overwrite newer typing')
  assert.match(healthy.ytext.toString(), /Typing while Git submits\./)
  assert.doesNotMatch(await git('show', `${ctx.accepted}:part.qmd`), /Typing while Git submits\./, 'the first immutable snapshot contains only its approved bytes')
  assert.equal(await git('show', 'HEAD^2:doc.qmd'), heldText.trimEnd(), 'held bytes remain in preservation history')
  await daemon.headChanged('paper', ctx.accepted)
  assert.equal(room.blocked, true, 'a healthy file revision does not resolve a held file')
  room.ydoc.transact(() => room.ytext.insert(room.ytext.length, 'Still holding after healthy acceptance.\n'))
  await daemon.flushRoom(room)
  assert.equal(proposals.length, 1, 'a later flush still cannot choose the held side')
  await daemon.flushRoom(healthy)
  await daemon.headChanged('paper', ctx.accepted)
  assert.equal(proposals.length, 2)
  assert.match(await git('show', `${ctx.accepted}:part.qmd`), /Typing while Git submits\./)
  assert.equal(await git('show', `${ctx.accepted}:doc.qmd`), incomingText.trimEnd())
  assert.equal(room.blocked, true)
  const chosenText = room.ytext.toString()
  const resolved = await daemon.submitFiles('paper', { expectedRevision: ctx.accepted, files: [{ path: 'doc.qmd', content: chosenText }] })
  assert.equal(resolved.status, 202)
  await daemon.headChanged('paper', ctx.accepted)
  assert.equal(room.blocked, false)
  assert.equal(await git('show', `${ctx.accepted}:doc.qmd`), chosenText.trimEnd())
  ctx.acceptProposals = false
  room.ydoc.transact(() => room.ytext.insert(room.ytext.length, 'Ordinary writing after resolution.\n'))
  await daemon.flushRoom(room)
  const submittedCount = proposals.length
  await daemon.flushRoom(room)
  assert.equal(proposals.length, submittedCount, 'a blur before acceptance does not resubmit the same immutable snapshot')
  ctx.accepted = proposals.at(-1)
  await remoteGit('update-ref', 'refs/tlda/source/paper', ctx.accepted)
  await daemon.headChanged('paper', ctx.accepted)
  assert.match(await git('show', `${ctx.accepted}:doc.qmd`), /Ordinary writing after resolution\./)
  assert.equal(room.blocked, false)
  await git('merge-base', '--is-ancestor', incoming, ctx.accepted)

  // Conflict handling must still work after an ordinary snapshot has moved
  // the shared working branch. A guarded proposal is not an explicit choice
  // for a different, later same-line collision.
  const nextBase = ctx.accepted
  const nextIncomingText = room.ytext.toString().replace('Ordinary writing after resolution.', 'Next incoming sentence.')
  room.ydoc.transact(() => {
    const from = room.ytext.toString().indexOf('Ordinary writing after resolution.')
    room.ytext.delete(from, 'Ordinary writing after resolution.'.length)
    room.ytext.insert(from, 'Next browser sentence.')
  })
  writeFileSync(incomingFile, nextIncomingText)
  const nextBlob = await git('hash-object', '-w', incomingFile)
  await indexedGit('read-tree', nextBase)
  await indexedGit('update-index', '--cacheinfo', `100644,${nextBlob},doc.qmd`)
  const nextTree = await indexedGit('write-tree')
  const nextInputs = await git('commit-tree', nextTree, '-p', nextBase, '-m', 'Next native inputs')
  ctx.accepted = await git('commit-tree', nextTree, '-p', nextBase, '-p', nextInputs, '-m', `Next native source\n\n${buildTreeMessageBody(nextInputs)}`)
  await git('push', remote, `${ctx.accepted}:refs/tlda/source/paper`)
  await daemon.headChanged('paper', ctx.accepted)
  assert.equal(room.blocked, true, 'ordinary snapshot history cannot bypass the next genuine collision')
  const secondChoice = room.ytext.toString()
  ctx.acceptProposals = true
  assert.equal((await daemon.submitFiles('paper', { expectedRevision: ctx.accepted, files: [{ path: 'doc.qmd', content: secondChoice }] })).status, 202)
  await daemon.headChanged('paper', ctx.accepted)
  assert.equal(room.blocked, false)
  const thirdBase = ctx.accepted
  const thirdIncomingText = secondChoice.replace('Next browser sentence.', 'Third incoming sentence.')
  room.ydoc.transact(() => {
    const from = room.ytext.toString().indexOf('Next browser sentence.')
    room.ytext.delete(from, 'Next browser sentence.'.length)
    room.ytext.insert(from, 'Third browser sentence.')
  })
  writeFileSync(incomingFile, thirdIncomingText)
  const thirdBlob = await git('hash-object', '-w', incomingFile)
  await indexedGit('read-tree', thirdBase)
  await indexedGit('update-index', '--cacheinfo', `100644,${thirdBlob},doc.qmd`)
  const thirdTree = await indexedGit('write-tree')
  const thirdInputs = await git('commit-tree', thirdTree, '-p', thirdBase, '-m', 'Third native inputs')
  ctx.accepted = await git('commit-tree', thirdTree, '-p', thirdBase, '-p', thirdInputs, '-m', `Third native source\n\n${buildTreeMessageBody(thirdInputs)}`)
  await git('push', remote, `${ctx.accepted}:refs/tlda/source/paper`)
  await daemon.headChanged('paper', ctx.accepted)
  assert.equal(room.blocked, true, 'new typing after an explicit resolution still receives a real three-way conflict judgment')
  // A new browser document must survive the server's old deck-only root list.
  // Resolve the held file first so this measures membership, not a conflict.
  await daemon.submitFiles('paper', { expectedRevision: ctx.accepted, files: [{ path: 'doc.qmd', content: room.ytext.toString() }] })
  await daemon.headChanged('paper', ctx.accepted)
  const notes = '# Notes\n\nA second editable document.\n'
  const added = await daemon.submitFiles('paper', { expectedRevision: ctx.accepted, files: [{ path: 'notes.md', content: notes }] })
  assert.equal(added.status, 202)
  assert.equal(await git('show', `${ctx.accepted}:notes.md`), notes.trimEnd())
  assert.match(await git('show', `${ctx.accepted}:doc.qmd`), /Third browser sentence/)
  await daemon.headChanged('paper', ctx.accepted)
  const notesRoom = await daemon.getRoom('paper', 'notes.md')
  notesRoom.ytext.insert(notesRoom.ytext.length, 'An ordinary browser edit.\n')
  await daemon.flushRoom(notesRoom)
  await daemon.headChanged('paper', ctx.accepted)
  assert.equal(await git('show', `${ctx.accepted}:notes.md`), notesRoom.ytext.toString().trimEnd())
  assert.equal(notesRoom.submission, null, 'the browser room observes accepted project source')
  // A removed document must not return when a different room saves, even
  // while metadata still names the old root across a server/daemon rollout.
  const originalRoots = [{ path: 'doc.qmd', format: 'qmd' }]
  ctx.documentRoots = [...originalRoots, { path: 'notes.md', format: 'markdown' }]
  const removed = await daemon.submitFiles('paper', { expectedRevision: ctx.accepted, deletedFiles: ['notes.md'] })
  assert.equal(removed.status, 202)
  await daemon.headChanged('paper', ctx.accepted)
  ctx.documentRoots = originalRoots
  await ctx.manager.sync([{ name: 'paper', mainFile: 'doc.qmd', documentRoots: originalRoots }], { prepareOnly: true })
  healthy.ytext.insert(healthy.ytext.length, 'Edit after deleting notes.\n')
  await daemon.flushRoom(healthy)
  await daemon.headChanged('paper', ctx.accepted)
  assert.ok(!(await git('ls-tree', '-r', '--name-only', ctx.accepted)).split('\n').includes('notes.md'))
})
