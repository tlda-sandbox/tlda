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
import { createDaemonApi, readFleetEvent } from '../daemon/server-http.mjs'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'
import { FleetStore } from '../server/lib/fleet-store.mjs'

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
const refused = /This route cannot verify owner approval.*tlda project remote push <remote> --approval chat#<id>/
const binding = () => JSON.parse(readFileSync(bindingsFile, 'utf8')).paper
const preview = () => command(checkout, 'preflight', 'overleaf')
// Git itself records command starts, including failed and no-op pushes.
function transport() {
  return readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(row => row.event === 'cmd_name' && ['push', 'fetch', 'ls-remote'].includes(row.name))
    .map(row => row.name)
}

let manager, request, beforeManual, beforePush, fleetFailure
const fleetStore = new FleetStore(join(root, 'fleet.db'), { taskDoc: false })
const fleetOrigin = 'https://fleet.example.invalid'
const fleetToken = 'disposable-read-token'
const fleetApi = createDaemonApi({ server: fleetOrigin, token: fleetToken, async fetchImpl(url, options) {
  const address = new URL(url)
  assert.equal(address.origin, fleetOrigin)
  const id = /^\/api\/events\/by-id\/([0-9]+)$/.exec(address.pathname)
  assert.ok(id)
  assert.equal(options.method, 'GET')
  assert.equal(options.headers.authorization, `Bearer ${fleetToken}`)
  assert.equal(options.redirect, 'error')
  assert.ok(options.signal instanceof AbortSignal)
  if (fleetFailure) return fleetFailure
  const event = fleetStore.getEventById(Number(id[1]))
  return event ? Response.json({ event }) : Response.json({ error: 'event not found' }, { status: 404 })
} })
const lookup = id => readFleetEvent(fleetApi, id)
async function start() {
  // Do not start the unrelated source submission watcher or contact a server.
  manager = createGitSyncManager({ bindingsFile, server: 'http://127.0.0.1:9', daemonId: 'local:test',
    automaticEdits: false, log: { info() {}, warn() {} },
    async execFile(file, args, options) {
      if (beforePush && args.includes('push')) {
        const action = beforePush
        beforePush = null
        action()
      }
      return execute(file, args, options)
    },
  })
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
      const { project, ...params } = request.params
      let result
      if (request.op === 'project-overleaf-push') {
        beforeManual?.()
        beforeManual = null
        result = await manager.pushOverleaf(project, params, lookup)
      } else {
        assert.equal(request.op, 'project-git-remote')
        result = await manager.remoteOperation(project, params.operation, params)
      }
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

  request = null
  await assert.rejects(push(), /Cite the chat explicitly approving/)
  await assert.rejects(push('--approval', 'yes'), /Invalid --approval/)
  await assert.rejects(push('main', ...approval), /Overleaf uses master/)
  await assert.rejects(run('push', 'OverLeaf'), /Cite the chat explicitly approving/)
  await assert.rejects(run('idle', 'overleaf', 'on'), refused)
  await assert.rejects(run('idle', 'overleaf', 'off'), refused)
  await assert.rejects(run('status', 'overleaf'), /Idle export is unavailable/)
  await assert.rejects(on(), refused)
  assert.equal(request, null, 'nothing to execute even if the receiving daemon is old')
  const before = transport()
  const oldPush = { operation: 'push', name: 'overleaf', branch: 'master', revision: tip, approval: approval[1] }
  for (const params of [{ operation: 'push', name: 'overleaf' }, oldPush,
    { ...oldPush, destination: bare, remoteCommit: base, verified: true }]) {
    await assert.rejects(legacy('project-git-remote', params), refused)
  }
  await assert.rejects(legacy('project-git-remote', { ...oldPush, operation: 'idle', enabled: true }), /unsupported|unknown/i)
  assert.deepEqual(binding(), original)
  console.log('PASS ordinary push wire refuses old requests and cannot dispatch an Overleaf push')

  local('remote', 'add', 'alias', supplement)
  local('remote', 'set-url', '--add', '--push', 'alias', supplement)
  local('remote', 'set-url', '--add', '--push', 'alias', 'https://git.overleaf.com/example-project')
  request = null
  await assert.rejects(run('push', 'alias', 'master', ...approval), /different fetch and push destinations/)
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
  const untracked = await preview()
  before.push('ls-remote')
  assert.ok(untracked.untrackedFiles.includes('new.tex'))
  assert.ok(![...untracked.files, ...untracked.changedFiles, ...untracked.historyFiles].includes('new.tex'))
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

  local('remote', 'set-url', 'overleaf', bare)
  const reviewed = edit('reviewed export')
  const owner = 'fleet:skip'
  const recipient = 'fleet:local-test'
  const storedChat = await fleetStore.share({ type: 'chat', from: owner, to: [recipient],
    text: `Approve paper ${reviewed} to overleaf/master for this test.` })
  const wrongSender = await fleetStore.share({ type: 'chat', from: recipient, to: [owner], text: 'Another sender.' })
  const wrongType = await fleetStore.share({ type: 'note', from: owner, to: [recipient], text: 'A note.' })
  const cite = ['--approval', `chat#${storedChat.id}`]
  const manual = (...args) => push(...cite, ...args)
  const manualParams = { name: 'overleaf', sourceDir: checkout, destination: bare, branch: 'master',
    revision: reviewed, remoteCommit: ordinary, approval: cite[1] }
  const pushCount = () => transport().filter(op => op === 'push').length
  const beforeManualPushes = pushCount()
  for (const id of [12345, wrongSender.id, wrongType.id]) {
    await assert.rejects(legacy('project-overleaf-push', { ...manualParams, approval: `chat#${id}` }), /not a stored chat from fleet:skip/)
  }
  fleetFailure = Response.json({ error: 'private upstream response' }, { status: 503 })
  await assert.rejects(legacy('project-overleaf-push', manualParams), error => {
    assert.match(error.message, /Fleet could not read chat#\d+ \(HTTP 503\)/)
    assert.doesNotMatch(error.message, /private upstream response/)
    return true
  })
  fleetFailure = null
  await assert.rejects(manual('--revision', ordinary), /checkout changed/)
  beforeManual = () => local('remote', 'set-url', 'overleaf', supplement)
  await assert.rejects(manual(), /destination changed/)
  local('remote', 'set-url', 'overleaf', bare)
  beforeManual = () => edit('after CLI preview')
  await assert.rejects(manual(), /checkout changed/)
  local('reset', '--hard', reviewed)
  beforeManual = () => git(bare, 'update-ref', 'refs/heads/master', base, ordinary)
  await assert.rejects(manual(), /moved from/)
  git(bare, 'update-ref', 'refs/heads/master', ordinary, base)
  assert.equal(pushCount(), beforeManualPushes)
  assert.equal(head(), ordinary)
  assert.equal(head(supplement), base)
  console.log('PASS authenticated event lookup and safe refusal for invalid chat, Fleet failure, changed commit, target and remote tip')

  // Rewind to another ancestor after the daemon has read the remote tip. A
  // normal fast-forward push would succeed here, so only the exact lease stops it.
  beforePush = () => git(bare, 'update-ref', 'refs/heads/master', base, ordinary)
  await assert.rejects(manual(), /Expected overleaf\/master at .* Push result unconfirmed/)
  assert.equal(pushCount(), beforeManualPushes + 1)
  assert.equal(head(), base)
  git(bare, 'update-ref', 'refs/heads/master', ordinary, base)
  console.log('PASS exact remote-tip lease rejects a rewind even though it would still be a fast-forward')

  const metadata = join(checkout, '.tlda-daemon.yaml')
  writeFileSync(metadata, 'agentConfigDir: test-only\n')
  assert.equal((await preview()).revision, reviewed)
  local('add', '.tlda-daemon.yaml')
  await assert.rejects(legacy('project-overleaf-push', manualParams), /dirty checkout/)
  local('commit', '-qm', 'track local metadata')
  const metadataCommit = head(checkout)
  writeFileSync(metadata, 'agentConfigDir: changed-locally\n')
  await assert.rejects(legacy('project-overleaf-push', { ...manualParams, revision: metadataCommit }), /dirty checkout/)
  local('restore', '.tlda-daemon.yaml')
  local('rm', '.tlda-daemon.yaml')
  local('commit', '-qm', 'remove local metadata')
  const reviewedHistory = await preview()
  assert.ok(reviewedHistory.historyFiles.includes('.tlda-daemon.yaml'))
  assert.ok(!reviewedHistory.files.includes('.tlda-daemon.yaml'))
  const historyChat = await fleetStore.share({ type: 'chat', from: owner, to: [recipient],
    text: `Approve paper ${reviewedHistory.revision} and its reviewed metadata history to overleaf/master for this test.` })
  const approvedHistory = { ...manualParams, revision: reviewedHistory.revision, approval: `chat#${historyChat.id}` }
  writeFileSync(metadata, 'agentConfigDir: untracked-locally\n')
  writeFileSync(join(checkout, 'unrelated.tex'), 'untracked work')
  writeFileSync(veto, 'pending')
  await assert.rejects(legacy('project-overleaf-push', approvedHistory), /Push result unconfirmed/)
  rmSync(veto)
  assert.equal(head(), ordinary)
  local('config', 'push.followTags', 'true')
  local('tag', '-a', 'local-only', '-m', 'local only', reviewedHistory.revision)
  const replacement = join(root, 'replacement.git')
  git(root, 'clone', '--bare', '-q', bare, replacement)
  beforePush = () => local('remote', 'set-url', 'overleaf', replacement)
  const pushed = await push('--approval', approvedHistory.approval, '--revision', reviewedHistory.revision)
  assert.equal(request.op, 'project-overleaf-push')
  assert.equal(pushed.approval, approvedHistory.approval)
  assert.equal(pushed.verifiedRemoteCommit, reviewedHistory.revision)
  assert.equal(head(), reviewedHistory.revision)
  assert.equal(git(bare, 'show', `${metadataCommit}:.tlda-daemon.yaml`), 'agentConfigDir: test-only')
  assert.equal(git(bare, 'ls-tree', 'HEAD', '--', '.tlda-daemon.yaml'), '')
  assert.equal(git(bare, 'ls-tree', 'HEAD', '--', 'unrelated.tex'), '')
  rmSync(join(checkout, 'unrelated.tex'))
  assert.equal(head(replacement), ordinary)
  assert.equal(git(bare, 'tag'), '')
  assert.equal(readFileSync(hook, 'utf8'), policy)
  assert.equal(local('status', '--porcelain'), '?? .tlda-daemon.yaml')
  console.log('PASS reviewed history including tracked metadata can push, while local metadata stays out and an alias swap cannot redirect it')

  // Git sees the actual Overleaf URL and runs its ordinary push protocol and
  // hooks. The only HTTPS helper in this test connects to the local bare repo.
  const aliasUrl = 'https://git.overleaf.com/disposable-paper'
  const gitHelpers = join(root, 'git-helpers')
  mkdirSync(gitHelpers)
  writeFileSync(join(gitHelpers, 'git-remote-https'), `#!/bin/sh
test "$2" = ${quote(aliasUrl)} || exit 24
IFS= read -r command && test "$command" = capabilities || exit 25
printf 'connect\n\n'
IFS= read -r command || exit 26
case "$command" in
  'connect git-upload-pack') service=upload-pack ;;
  'connect git-receive-pack') service=receive-pack ;;
  *) exit 27 ;;
esac
printf '\n'
exec git "$service" ${quote(bare)}
`, { mode: 0o755 })
  process.env.GIT_EXEC_PATH = gitHelpers
  process.env.GIT_ALLOW_PROTOCOL = 'file:https'
  local('remote', 'set-url', 'origin', aliasUrl)
  const aliasCommit = edit('reviewed through the origin alias')
  const aliasChat = await fleetStore.share({ type: 'chat', from: owner, to: [recipient],
    text: `Approve paper ${aliasCommit} to origin/master at ${aliasUrl} for this test.` })
  assert.equal((await run('preflight', 'origin')).destination, aliasUrl)
  const aliased = await run('push', 'origin', '--approval', `chat#${aliasChat.id}`)
  assert.equal(aliased.verifiedRemoteCommit, aliasCommit)
  assert.equal(head(), aliasCommit)
  assert.equal(head(supplement), base)
  assert.equal(request.op, 'project-overleaf-push')
  console.log('PASS the real Overleaf URL classifier routes an origin alias through the manual command')
} finally {
  await manager?.closeAll()
  await new Promise(resolve => daemon.close(resolve))
  fleetStore.close()
  rmSync(root, { recursive: true, force: true })
}
