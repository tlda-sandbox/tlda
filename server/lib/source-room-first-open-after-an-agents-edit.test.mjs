// An agent's edit to a section nobody has open is accepted, and another
// section is saved after it. The room's checkout then stands on a version with
// the edit in it, over a file that still has the text from before. Opening that
// section has to show the edit. Taken for somebody's unrecorded text, the old
// file stopped the section from opening, and after that everything typed there
// was a conflict that nobody had made.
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

test('a section first opened after an agent changed it has the agent\'s edit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-first-open-'))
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
  const accept = async revision => {
    head = revision
    await server('update-ref', 'refs/tlda/source/paper', head)
    await daemon.headChanged('paper', head)
  }
  const type = (room, words) => room.ytext.insert(room.ytext.length - 1, words)
  const beds = await daemon.getRoom('paper', 'beds.tex')
  type(beds, ' Dug over.')
  await daemon.flushRoom(beds)
  await accept(sent.at(-1))

  const agent = join(root, 'agent')
  await execFile('git', ['clone', '-q', remote, agent])
  const theirs = run(agent)
  await theirs('fetch', '-q', 'origin', 'refs/tlda/source/paper')
  await theirs('checkout', '-q', '--detach', 'FETCH_HEAD')
  await theirs('config', 'user.name', 'agent')
  await theirs('config', 'user.email', 'agent@example.test')
  writeFileSync(join(agent, 'shed.tex'), 'Shed, by the agent.\n')
  await theirs('commit', '-qam', 'inputs')
  const inputsNow = await theirs('rev-parse', 'HEAD')
  const edit = await theirs('commit-tree', 'HEAD^{tree}', '-p', head, '-p', inputsNow, '-m', `agent\n\n${buildTreeMessageBody(inputsNow)}`)
  await theirs('push', '-q', 'origin', `${edit}:refs/tlda/source/paper`)
  await accept(edit)

  type(beds, ' Planted.')
  await daemon.flushRoom(beds)
  await accept(sent.at(-1))
  assert.equal(await server('show', `${head}:shed.tex`), 'Shed, by the agent.')

  const shed = await daemon.getRoom('paper', 'shed.tex')
  assert.equal(shed.ytext.toString(), 'Shed, by the agent.\n')
  assert.equal(shed.blocked, false)
  type(shed, ' Swept.')
  await daemon.flushRoom(shed)
  assert.equal(await server('show', `${sent.at(-1)}:shed.tex`), 'Shed, by the agent. Swept.')
  assert.equal(await server('show', `${sent.at(-1)}:beds.tex`), 'Beds. Dug over. Planted.')
})
