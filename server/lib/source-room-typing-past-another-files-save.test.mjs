// A section is saved, and typing goes on in the same line. Before that save is
// built, another section is saved on top of it, so the version that is accepted
// is the other section's, with the first one's save inside. The first editor
// has to go on from what it last sent. Measured from the version before that,
// its own words were a conflict with nobody, and nothing typed in that file
// after it reached the paper.
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }

test('typing on in a line goes through when another file\'s save is accepted with the last one in it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-typing-past-'))
  const working = join(root, 'paper', '.source-room', 'working'), remote = join(root, 'server.git')
  mkdirSync(working, { recursive: true })
  const run = cwd => async (...args) => (await execFile('git', args, { cwd, encoding: 'utf8' })).stdout.trimEnd()
  const git = run(working)
  await execFile('git', ['init', '-q', '--bare', remote])
  const server = run(remote)
  await git('init', '-q', '-b', 'tlda/paper')
  await git('config', 'user.name', 'test author')
  await git('config', 'user.email', 'author@example.test')
  writeFileSync(join(working, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\input{beds}\n\\input{shed}\n\\end{document}\n')
  writeFileSync(join(working, 'beds.tex'), 'Beds.\n')
  writeFileSync(join(working, 'shed.tex'), 'Shed.\n')
  await git('add', '.')
  await git('commit', '-qm', 'first draft')
  const inputs = await git('rev-parse', 'HEAD')
  let head = await git('commit-tree', 'HEAD^{tree}', '-p', inputs, '-m', `first draft\n\n${buildTreeMessageBody(inputs)}`)
  await git('push', '-q', remote, `${head}:refs/tlda/source/paper`)
  await git('reset', '-q', '--hard', head)

  const sent = []
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'source-room', server: 'http://unused.test', remoteUrlFor: () => remote,
    preserveAcceptedBuildTree: true, automaticEdits: false, recoveryOperation: 'edit', log: quiet,
    onProposalSubmitted: async event => { sent.push(event.revision) },
  })
  let publication = Promise.resolve()
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project), readProject: async name => ({ name, mainFile: 'main.tex' }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => ({
      head: async () => head,
      isAncestor: async (a, b) => server('merge-base', '--is-ancestor', a, b).then(() => true, () => false),
      readManifest: async revision => (await server('ls-tree', '-r', revision)).split('\n').map(line => {
        const [header, path] = line.split('\t'); const [mode, , sha256] = header.split(' ')
        return { path, mode, sha256 }
      }),
      readBlobBytes: async blob => (await execFile('git', ['cat-file', 'blob', blob], { cwd: remote, encoding: 'buffer' })).stdout,
    }) }),
    serializedPublication: (_project, operation) => { const result = publication.then(operation); publication = result.catch(() => {}); return result },
    readClientSourceManifest: async () => ['main.tex', 'beds.tex', 'shed.tex'], gitSyncManagerForProject: () => manager,
    pushDelayMs: 60_000, log: quiet,
  })
  t.after(async () => { daemon.closeAll(); await manager.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const beds = await daemon.getRoom('paper', 'beds.tex'), shed = await daemon.getRoom('paper', 'shed.tex')
  const type = (room, words) => room.ytext.insert(room.ytext.length - 1, words)

  type(beds, ' Dug over.')
  await daemon.flushRoom(beds)
  type(beds, ' Planted.')
  type(shed, ' Swept.')
  await daemon.flushRoom(shed)
  assert.equal(sent.length, 2)
  // Only the second is built: it has the first in it.
  await server('merge-base', '--is-ancestor', sent[0], sent[1])
  head = sent[1]
  await server('update-ref', 'refs/tlda/source/paper', head)
  await daemon.headChanged('paper', head)

  assert.equal(beds.blocked, false, 'held as a conflict with its own words')
  assert.equal(beds.ytext.toString(), 'Beds. Dug over. Planted.\n')
  await daemon.flushRoom(beds)
  assert.equal(await server('show', `${sent.at(-1)}:beds.tex`), 'Beds. Dug over. Planted.')
  assert.equal(await server('show', `${sent.at(-1)}:shed.tex`), 'Shed. Swept.')
})
