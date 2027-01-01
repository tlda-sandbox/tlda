// Someone and an agent both change a line, and each changes another line the
// other leaves alone. The editor holds the text and offers two choices. Either
// one used to take out everything the other side had done in the file. The
// choice is about the line both changed; the rest of both goes in.
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }

const BEDS = 'One.\n\nTwo.\n\nThree.\n\nFour.\n'

async function paper(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-choice-'))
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
  writeFileSync(join(working, 'beds.tex'), BEDS)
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
  const start = () => createSourceRoomDaemon({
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
  const daemons = [start()]
  t.after(async () => { daemons.at(-1).closeAll(); await manager.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const accept = async revision => {
    head = revision
    await server('update-ref', 'refs/tlda/source/paper', head)
    await daemons.at(-1).headChanged('paper', head)
  }
  const agent = join(root, 'agent')
  await execFile('git', ['clone', '-q', remote, agent])
  const theirs = run(agent)
  await theirs('config', 'user.name', 'agent')
  await theirs('config', 'user.email', 'agent@example.test')
  const agentWrites = async text => {
    await theirs('fetch', '-q', 'origin', 'refs/tlda/source/paper')
    await theirs('checkout', '-q', '--detach', 'FETCH_HEAD')
    writeFileSync(join(agent, 'beds.tex'), text)
    await theirs('commit', '-qam', 'inputs')
    const inputsNow = await theirs('rev-parse', 'HEAD')
    const edit = await theirs('commit-tree', 'HEAD^{tree}', '-p', head, '-p', inputsNow, '-m', `agent\n\n${buildTreeMessageBody(inputsNow)}`)
    await theirs('push', '-q', 'origin', `${edit}:refs/tlda/source/paper`)
    await accept(edit)
  }
  return {
    root, server, agentWrites, accept, get head() { return head }, get daemon() { return daemons.at(-1) },
    restart() { daemons.at(-1).closeAll(); daemons.push(start()) },
  }
}
const type = (room, after, words) => room.ytext.insert(room.ytext.toString().indexOf(after) + after.length, words)

for (const [choice, shared] of [['held', 'Two, mine.'], ['accepted', 'Two, by the agent.']]) {
  test(`choosing ${choice === 'held' ? 'my edit' : 'the accepted version'} settles the line both changed and keeps the rest of both`, async t => {
    const project = await paper(t)
    const room = await project.daemon.getRoom('paper', 'beds.tex')
    const told = []
    room.clients.add({ readyState: 1, send: raw => told.push(JSON.parse(raw)) })
    type(room, 'Two', ', mine')
    type(room, 'Three.', ' Mine.')
    await project.agentWrites(BEDS.replace('Two.', 'Two, by the agent.').replace('Four.', 'Four. Agent.'))
    assert.equal(room.blocked, true)
    assert.equal(told.findLast(message => message.status === 'conflict').choiceKeepsBoth, true)
    const accepted = `${await project.server('show', `${project.head}:beds.tex`)}\n`
    const answer = await project.daemon.submitFiles('paper', {
      expectedRevision: project.head, resolveHeld: choice,
      files: [{ path: 'beds.tex', content: choice === 'held' ? room.ytext.toString() : accepted }],
    })
    assert.equal(answer.body.ok, true, answer.body.error)
    const both = BEDS.replace('Two.', shared).replace('Three.', 'Three. Mine.').replace('Four.', 'Four. Agent.')
    assert.equal(room.ytext.toString(), both)
    assert.equal(room.blocked, false)
    assert.equal(`${await project.server('show', `${answer.body.revision}:beds.tex`)}\n`, both)
  })
}

test('a hold left on text nobody has changed clears when the file is opened', async t => {
  const project = await paper(t)
  await project.daemon.getRoom('paper', 'beds.tex')
  const record = join(project.root, 'paper', '.source-room', 'rooms', 'beds.tex.json')
  const before = readFileSync(record, 'utf8')
  project.daemon.closeAll()
  writeFileSync(record, JSON.stringify({ ...JSON.parse(before), blocked: true }))
  project.restart()
  await project.agentWrites(BEDS.replace('Two.', 'Two, by the agent.'))
  const room = await project.daemon.getRoom('paper', 'beds.tex')
  assert.equal(room.blocked, false)
  assert.equal(room.ytext.toString(), BEDS.replace('Two.', 'Two, by the agent.'))
})
