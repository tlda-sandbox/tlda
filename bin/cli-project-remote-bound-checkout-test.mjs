#!/usr/bin/env node
// Real CLI → isolated lifecycle socket → Git sync manager → local bare Git.
// The isolated binding supplies the checkout without creating a server project.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createConnection, createServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createGitSyncManager } from '../daemon/git-sync-manager.mjs'
import { createRemoteGitBridge } from '../daemon/remote-git-bridge.mjs'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'

const repo = join(import.meta.dirname, '..')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-cli-remote-')))
const checkout = join(root, 'paper')
const bare = join(root, 'paper.git')
const supplement = join(root, 'supplement.git')
const peer = join(root, 'peer')
const configDir = join(root, 'config')
const bindingsFile = join(configDir, 'source-bindings.test.json')
const trace = join(root, 'git-events.jsonl')
mkdirSync(configDir)
writeFileSync(join(configDir, 'server.yaml'), '')
writeFileSync(join(configDir, 'daemon.yaml'), `machineId: test
environments:
  default: test
  values:
    test:
      database: http://127.0.0.1:9
      store: http://127.0.0.1:9
      licenseKey: ""
`)

Object.assign(process.env, {
  TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'test', FLEET_ID: 'fleet:local-test',
  GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TRACE2_EVENT: trace, TLDA_REMOTE_PUSH: '1', TLDA_PUSH_APPROVAL_ID: 'chat#12345',
  GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Reader', GIT_COMMITTER_NAME: 'Reader',
  GIT_AUTHOR_EMAIL: 'reader@example.org', GIT_COMMITTER_EMAIL: 'reader@example.org',
})
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const local = (...args) => git(checkout, ...args)
const head = (dir = bare) => git(dir, 'rev-parse', 'HEAD')
function commit(dir, file, text) {
  writeFileSync(join(dir, file), text)
  git(dir, 'add', '--', file)
  git(dir, 'commit', '-qm', 'edit')
  return head(dir)
}
const execute = promisify(execFile)
async function command(cwd, ...args) {
  const result = await execute(process.execPath, [join(repo, 'cli/tlda.mjs'), '--env', 'test', 'project', 'remote', ...args], { cwd, timeout: 20000 })
  return JSON.parse(result.stdout)
}
const run = (...args) => command(root, ...args, '--project', 'paper')
// Local syntax controls, never sent outside the test directory.
const approval = ['--approval', 'chat#12345']
const push = (...args) => run('push', 'overleaf', ...args)
const on = () => run('idle', 'overleaf', 'on', '--approval', 'chat#23456', '--idle-seconds', '1')
const edit = text => commit(checkout, 'paper.tex', text)
const refused = /cannot verify owner approval/
const binding = () => JSON.parse(readFileSync(bindingsFile, 'utf8')).paper
const preview = () => command(checkout, 'preflight', 'overleaf')
// Git itself records command starts, including failed and no-op pushes.
function transport() {
  return readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(row => row.event === 'cmd_name' && ['push', 'fetch', 'ls-remote'].includes(row.name))
    .map(row => row.name)
}

let manager, request
async function start() {
  // Do not start the unrelated source submission watcher or contact a server.
  manager = createGitSyncManager({ bindingsFile, server: 'http://127.0.0.1:9', daemonId: 'local:test',
    automaticEdits: false, log: { info() {}, warn() {} } })
  if (!existsSync(bindingsFile)) manager.bindSource('paper', checkout, { documentRoots: ['paper.tex'] })
  await manager.sync([{ name: 'paper' }], { prepareOnly: true })
}
const daemon = createServer({ allowHalfOpen: true }, socket => {
  let raw = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => { raw += chunk })
  socket.on('end', async () => {
    try {
      request = JSON.parse(raw)
      const { project, operation, ...params } = request.params
      assert.equal(request.op, 'project-git-remote')
      const result = await manager.remoteOperation(project, operation, params)
      socket.end(`${JSON.stringify({ ok: true, result })}\n`)
    } catch (error) { socket.end(`${JSON.stringify({ ok: false, error: error.message })}\n`) }
  })
})

const socketPath = daemonLifecycleSocketPath(configDir, 'test')
// Older clients speak directly to the same socket. Do not let a CLI refusal
// mask a daemon that still accepts their original request shapes.
async function legacy(op, params) {
  const socket = createConnection(socketPath)
  socket.end(JSON.stringify({ op, params: { project: 'paper', ...params } }))
  let raw = ''
  for await (const chunk of socket) raw += chunk
  const reply = JSON.parse(raw)
  if (!reply.ok) throw new Error(reply.error)
  return reply.result
}

try {
  await new Promise(resolve => daemon.listen(socketPath, resolve))
  git(root, 'init', '--bare', '-q', '-b', 'master', bare)
  git(root, 'clone', '-q', bare, peer)
  commit(peer, 'other.tex', 'collaborator')
  commit(peer, 'paper.tex', 'original')
  git(peer, 'push', 'origin', 'master')
  git(root, 'clone', '-q', '-o', 'overleaf', bare, checkout)
  git(root, 'clone', '--bare', '-q', bare, supplement)
  const base = head()
  local('switch', '-qc', 'tlda/paper')
  git(root, 'init', '--bare', '-q', join(root, 'primary.git'))
  local('remote', 'add', 'origin', join(root, 'primary.git'))
  local('remote', 'add', 'supplement', supplement)
  // Exercise the installed hook through the daemon, including the final
  // decision of a repository-specific check after a valid reference.
  const hook = join(checkout, '.git/hooks/pre-push')
  const veto = join(root, 'reject-update')
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  const policy = `#!/bin/sh
${quote(process.execPath)} ${quote(join(repo, 'bin/overleaf-pre-push.mjs'))} "$@" || exit "$?"
if test -f ${quote(veto)}; then echo 'Local review still pending' >&2; exit 1; fi
`
  writeFileSync(hook, policy, { mode: 0o755, flag: 'wx' })
  await start()
  const primary = await run('push', 'origin')
  assert.deepEqual(request.params, { project: 'paper', operation: 'push', name: 'origin' })
  assert.equal(primary.branch, 'tlda/paper')
  assert.equal(git(join(root, 'primary.git'), 'rev-parse', primary.branch), base)
  local('config', 'remote.supplement.tldaApprovalRequired', 'true')
  const review = (...args) => run('push', 'supplement', 'review', ...args)
  await assert.rejects(review(), /Cite the chat explicitly approving/)
  await assert.rejects(review('--approval', 'yes'), /Invalid --approval/)
  writeFileSync(veto, 'pending')
  await assert.rejects(review(...approval), /Local review still pending/)
  assert.equal(git(supplement, 'branch', '--list', 'review'), '')
  rmSync(veto)
  assert.equal((await review('--approval', '12345')).commit, base)
  assert.equal(git(supplement, 'rev-parse', 'refs/heads/review'), base)
  assert.equal(request.params.approval, 'chat#12345')
  assert.equal(readFileSync(hook, 'utf8'), policy)
  assert.equal(transport().filter(op => op === 'push').length, 5) // seed, ordinary, two hook refusals, approved
  console.log('PASS ordinary push, coauthor hook, malformed reference, independent veto and approved local update')

  assert.equal(manager.configureOverleafIdle, undefined)
  assert.doesNotMatch(readFileSync(join(repo, 'bin/fleet-daemon.mjs'), 'utf8'), /project-overleaf-idle/)
  commit(checkout, 'panel.pdf', 'panel bytes')
  commit(checkout, 'removed.txt', 'in history')
  local('rm', 'removed.txt')
  const tip = edit('revised')
  const initialConfig = readFileSync(join(checkout, '.git/config'), 'utf8')
  const original = binding()
  const plan = await preview()
  assert.equal(plan.destination, bare)
  assert.equal(plan.sourceBranch, 'refs/heads/tlda/paper')
  assert.equal(plan.branch, 'master')
  assert.equal(plan.revision, tip)
  assert.equal(plan.remoteCommit, base)
  assert.deepEqual(plan.files, ['other.tex', 'panel.pdf', 'paper.tex'])
  assert.deepEqual(plan.changedFiles, ['panel.pdf', 'paper.tex'])
  assert.ok(plan.historyFiles.includes('removed.txt'))
  assert.equal(head(), base)
  assert.equal(transport().at(-1), 'ls-remote')
  console.log('PASS read-only preview of the actual work branch, destination, whole tree and deleted history')

  const before = transport()
  request = null
  await assert.rejects(push(), refused)
  await assert.rejects(push('--approval', 'yes'), refused)
  await assert.rejects(push('master', ...approval), refused)
  await assert.rejects(run('push', 'OverLeaf', ...approval), refused)
  await assert.rejects(run('idle', 'overleaf', 'on'), refused)
  await assert.rejects(run('idle', 'overleaf', 'off'), refused)
  await assert.rejects(run('status', 'overleaf'), /cannot verify owner approval/)
  await assert.rejects(on(), refused)
  assert.equal(request, null, 'nothing to execute even if the receiving daemon is old')
  const oldPush = { operation: 'push', name: 'overleaf', branch: 'master', revision: tip, approval: approval[1] }
  for (const params of [{ operation: 'push', name: 'overleaf' }, oldPush,
    { ...oldPush, destination: bare, remoteCommit: base, verified: true }]) {
    await assert.rejects(legacy('project-git-remote', params), refused)
  }
  await assert.rejects(legacy('project-git-remote', { ...oldPush, operation: 'idle', enabled: true }), /unsupported|unknown/i)
  assert.deepEqual(binding(), original)
  console.log('PASS new CLI blocks calls before dispatch, daemon refuses old and pinned requests and synthetic approval')

  local('remote', 'add', 'alias', supplement)
  local('remote', 'set-url', '--add', '--push', 'alias', supplement)
  local('remote', 'set-url', '--add', '--push', 'alias', 'https://git.overleaf.com/example-project')
  request = null
  await assert.rejects(run('push', 'alias', 'master', ...approval), refused)
  assert.equal(request, null)
  await assert.rejects(legacy('project-git-remote', { ...oldPush, name: 'alias' }), refused)
  for (const remote of ['overleaf', 'alias']) {
    for (const mode of ['branch', 'tlda-project']) {
      const bridge = createRemoteGitBridge({ sourceDir: checkout, remote, mode, project: 'paper',
        daemonId: 'local:test', branch: 'master', onRemoteSettled: assert.fail, withCheckout: action => action() })
      await assert.rejects(bridge.publish(tip), refused)
    }
  }
  local('remote', 'remove', 'alias')
  assert.deepEqual(transport(), before)
  assert.equal(head(), base)
  assert.equal(head(supplement), base)
  console.log('PASS multi-URL aliases and both bridge publication modes stopped before any Git transport')

  await manager.closeAll()
  const saved = { project: 'paper', sourceDir: checkout, remote: 'overleaf', destination: bare,
    branch: 'master', remoteCommit: base, sourceBranch: plan.sourceBranch, scope: plan.scope,
    seconds: 1, approval: 'chat#23456' }
  writeFileSync(bindingsFile, JSON.stringify({ paper: { ...original, overleafIdle: saved } }))
  await start()
  await delay(2200)
  assert.ok(!Object.hasOwn(manager.bindingRecords()[0], 'overleafIdle'))
  local('remote', 'set-url', 'overleaf', supplement)
  await assert.rejects(on(), refused)
  await assert.rejects(legacy('project-git-remote', { ...oldPush, destination: supplement }), refused)
  assert.deepEqual(binding(), { ...original, overleafIdle: saved })
  local('remote', 'set-url', 'overleaf', bare)
  await manager.closeAll()
  await start()
  edit('after restart')
  await delay(2200)
  await assert.rejects(on(), refused)
  assert.deepEqual(binding(), { ...original, overleafIdle: saved })
  assert.deepEqual(transport(), before)
  assert.equal(head(), base)
  assert.equal(head(supplement), base)
  console.log('PASS saved one-second setting inert and unchanged across restart, edit and destination replacement')

  writeFileSync(join(checkout, 'new.tex'), 'not committed')
  await assert.rejects(preview(), /dirty checkout/)
  local('add', 'new.tex')
  await assert.rejects(preview(), /dirty checkout/)
  local('commit', '-qm', 'include new file')
  local('switch', '-q', 'master')
  await assert.rejects(preview(), /Preflight requires refs\/heads\/tlda\/paper/)
  local('switch', '-q', 'tlda/paper')
  local('remote', 'set-url', '--push', 'overleaf', supplement)
  await assert.rejects(preview(), /different fetch and push destinations/)
  local('config', '--unset', 'remote.overleaf.pushurl')
  assert.deepEqual(transport(), before)
  console.log('PASS preview refuses dirty, staged, wrong-branch and split-destination checkouts')

  // Replace the push URL after the bridge has started its read. Both
  // dispatch sites must recheck, with no second fetch-and-merge attempt.
  for (const [mode, read] of [['branch', 'fetch'], ['tlda-project', 'ls-remote']]) {
    const prior = transport()
    const bridge = createRemoteGitBridge({ sourceDir: checkout, remote: 'supplement', mode, project: 'paper',
      daemonId: 'local:test', branch: 'master', onRemoteSettled: assert.fail, withCheckout: action => action(),
      execFile: async (command, args, options) => {
        const result = await execute(command, args, options)
        if (args[0] === read) local('remote', 'set-url', '--push', 'supplement', 'git@git.overleaf.com:example')
        return result
      },
    })
    await assert.rejects(bridge.publish(head(checkout)), refused)
    assert.deepEqual(transport(), [...prior, read])
    local('config', '--unset', 'remote.supplement.pushurl')
  }
  console.log('PASS both bridges recheck after a mid-operation URL change and never attempt a push')

  // A new tip is unknown until a separate, deliberate fetch. Preflight
  // must not acquire objects or change any local or remote refs.
  const incoming = commit(peer, 'other.tex', 'collaborator revision')
  git(peer, 'push', 'origin', 'master')
  const localTip = head(checkout)
  const refs = local('show-ref')
  const fetchHead = join(checkout, '.git/FETCH_HEAD')
  const fetchContents = () => existsSync(fetchHead) ? readFileSync(fetchHead, 'utf8') : null
  const priorFetch = fetchContents()
  await assert.rejects(preview(), /missing locally/)
  assert.equal(transport().at(-1), 'ls-remote')
  assert.throws(() => local('cat-file', '-e', incoming))
  assert.equal(local('show-ref'), refs)
  assert.equal(fetchContents(), priorFetch)
  local('fetch', 'overleaf')
  await assert.rejects(preview(), /diverged history/)
  assert.equal(head(checkout), localTip)
  await run('pull', 'overleaf')
  assert.equal(request.params.branch, 'master')
  assert.equal(local('show', 'HEAD:other.tex'), 'collaborator revision')
  assert.equal(local('show', 'HEAD:paper.tex'), 'after restart')
  assert.equal((await preview()).remoteCommit, incoming)
  assert.equal(head(), incoming)
  assert.equal(head(supplement), base)
  assert.equal(local('status', '--porcelain'), '')
  assert.equal(readFileSync(join(checkout, '.git/config'), 'utf8'), initialConfig)
  console.log('PASS incoming tip preview leaves objects and refs alone, divergence stops, explicit pull preserves both edits')

  // A real fetch and merge through an SSH-form address. The only transport
  // executable reads the disposable bare repository, without a network client.
  const transportScript = join(root, 'local-upload-pack')
  writeFileSync(transportScript, `#!/bin/sh
test "$1" = "git@example.invalid" && test "$2" = "git-upload-pack 'paper.git'" || exit 24
exec git-upload-pack ${quote(bare)}
`, { mode: 0o755 })
  process.env.GIT_SSH_COMMAND = quote(transportScript)
  process.env.GIT_SSH_VARIANT = 'simple'
  process.env.GIT_ALLOW_PROTOCOL = 'file:ssh'
  local('remote', 'set-url', 'overleaf', 'git@example.invalid:paper.git')
  const remoteEdit = commit(peer, 'other.tex', 'incoming through SSH')
  git(peer, 'push', 'origin', 'master')
  const beforePull = transport()
  await assert.rejects(preview(), /credential-free Overleaf HTTPS URL/)
  assert.deepEqual(transport(), beforePull)
  await assert.rejects(run('pull', 'overleaf', 'wrong-branch'), /Overleaf uses master/)
  await run('pull', 'overleaf')
  assert.equal(request.params.branch, 'master')
  assert.equal(local('show', 'HEAD:other.tex'), 'incoming through SSH')
  assert.equal(head(), remoteEdit)
  assert.deepEqual(transport().slice(beforePull.length), ['ls-remote', 'ls-remote', 'fetch'])
  console.log('PASS SSH-form pull preserves default branch checks and merges the edit, preview stays restricted')

  const ordinary = commit(peer, 'other.tex', 'ordinary pull')
  git(peer, 'push', 'origin', 'master')
  local('remote', 'add', 'reviewer', bare)
  const prior = transport()
  await run('pull', 'reviewer', 'master')
  assert.equal(local('show', 'HEAD:other.tex'), 'ordinary pull')
  assert.equal(head(), ordinary)
  assert.deepEqual(transport().slice(prior.length), ['fetch'])
  console.log('PASS ordinary pull runs one fetch and merges the incoming edit')
} finally {
  await manager?.closeAll()
  await new Promise(resolve => daemon.close(resolve))
  rmSync(root, { recursive: true, force: true })
}
