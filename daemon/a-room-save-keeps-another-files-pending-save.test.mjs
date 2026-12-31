// Two files of one paper are saved from the browser within one build. The
// second save is sent while the first is still building, so the accepted
// revision both were pinned to has neither. The second descends from the first,
// and has to hold its text too, or publishing it would undo it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitProjectSync } from './git-project-sync.mjs'
import { parseBuildTreeTrailer } from '../shared/build-tree-trailers.mjs'

const execFile = promisify(execFileCb)

async function paperRoom(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-two-files-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const room = join(root, 'room'), remote = join(root, 'server.git')
  const git = async (...args) => (await execFile('git', args, { cwd: room, encoding: 'utf8' })).stdout.trimEnd()
  await execFile('git', ['init', '-q', '--bare', remote])
  await execFile('git', ['init', '-q', '-b', 'tlda/paper', room])
  await git('config', 'user.name', 'Room')
  await git('config', 'user.email', 'room@example.test')
  writeFileSync(join(room, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\input{beds}\n\\input{shed}\n\\end{document}\n')
  writeFileSync(join(room, 'beds.tex'), 'Beds.\n')
  writeFileSync(join(room, 'shed.tex'), 'Shed.\n')
  await git('add', '.')
  await git('commit', '-qm', 'first draft')
  const tree = await git('rev-parse', 'HEAD^{tree}')
  const inputs = await git('commit-tree', tree, '-m', 'build tree', '-m', 'Tlda-Build-Tree-Scope: closure')
  const accepted = await git('commit-tree', tree, '-p', inputs, '-m', 'tlda project revision', '-m', `Tlda-Build-Tree: ${inputs}`)
  await git('push', '-q', remote, `${accepted}:refs/tlda/source/paper`)
  await git('reset', '-q', '--hard', accepted)
  const sync = createGitProjectSync({
    sourceDir: room, project: 'paper', daemonId: 'source-room:paper', bindingId: 'paper', remote,
    documentRoots: ['main.tex'], preserveAcceptedBuildTree: true, log: { info() {}, warn() {}, error() {} },
  })
  const save = (path, content) => sync.submitRoomFiles({
    files: [{ path, content }], expectedRevision: accepted, hasExpectedRevision: true, materialize: false,
  })
  return { git, remote, accepted, save }
}

test('a save sent while another file is still building keeps that file\'s words', async t => {
  const { git, save } = await paperRoom(t)
  const first = await save('beds.tex', 'Beds, dug over.\n')
  assert.equal(first.ok, true, JSON.stringify(first))
  const second = await save('shed.tex', 'Shed, swept.\n')
  assert.equal(second.ok, true, JSON.stringify(second))
  await git('merge-base', '--is-ancestor', first.revision, second.revision)
  const inputs = parseBuildTreeTrailer(await git('log', '-1', '--format=%B', second.revision))
  for (const held of [second.revision, inputs]) {
    assert.equal(await git('show', `${held}:beds.tex`), 'Beds, dug over.')
    assert.equal(await git('show', `${held}:shed.tex`), 'Shed, swept.')
  }
})

test('once an agent\'s version is accepted instead, a save is based on that', async t => {
  const { git, remote, accepted, save } = await paperRoom(t)
  await save('beds.tex', 'Beds, dug over.\n')
  const blob = await git('hash-object', '-w', 'main.tex')
  await git('read-tree', accepted)
  await git('update-index', '--add', '--cacheinfo', `100644,${blob},agent.tex`)
  const tree = await git('write-tree')
  const inputs = await git('commit-tree', tree, '-m', 'build tree', '-m', 'Tlda-Build-Tree-Scope: closure')
  const agents = await git('commit-tree', tree, '-p', accepted, '-p', inputs, '-m', 'tlda project revision', '-m', `Tlda-Build-Tree: ${inputs}`)
  await git('push', '-q', remote, `${agents}:refs/tlda/source/paper`)
  const sync = createGitProjectSync({
    sourceDir: await git('rev-parse', '--show-toplevel'), project: 'paper', daemonId: 'source-room:paper', bindingId: 'paper', remote,
    documentRoots: ['main.tex'], preserveAcceptedBuildTree: true, log: { info() {}, warn() {}, error() {} },
  })
  const next = await sync.submitRoomFiles({ files: [{ path: 'shed.tex', content: 'Shed, swept.\n' }], expectedRevision: agents, hasExpectedRevision: true, materialize: false })
  assert.equal(next.ok, true, JSON.stringify(next))
  assert.equal(await git('show', `${next.revision}:beds.tex`), 'Beds.')
  assert.equal(await git('show', `${next.revision}:shed.tex`), 'Shed, swept.')
})
