#!/usr/bin/env node
// Real CLI → lifecycle socket → Git sync manager → existing hook → bare Git.
// The isolated binding supplies the checkout without creating a server project.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createGitSyncManager } from '../daemon/git-sync-manager.mjs'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'

const repo = join(import.meta.dirname, '..')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-cli-remote-')))
const checkout = join(root, 'paper')
const bare = join(root, 'paper.git')
const supplement = join(root, 'supplement.git')
const peer = join(root, 'peer')
const configDir = join(root, 'config')
const bindingsFile = join(configDir, 'source-bindings.test.json')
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
const cli = promisify(execFile)
async function command(cwd, ...args) {
  const result = await cli(process.execPath, [join(repo, 'cli/tlda.mjs'), '--env', 'test', 'project', 'remote', ...args], { cwd, timeout: 20000 })
  return JSON.parse(result.stdout)
}
const run = (...args) => command(root, ...args, '--project', 'paper')
// Local syntax controls, never sent outside the test directory.
const approval = ['--approval', 'chat#12345']
const push = (...args) => run('push', 'overleaf', ...args)
const status = () => run('status', 'overleaf')
const on = (period = 1) => run('idle', 'overleaf', 'on', '--approval', 'chat#23456', '--idle-seconds', String(period))
const off = () => run('idle', 'overleaf', 'off')
const edit = text => commit(checkout, 'paper.tex', text)
async function until(predicate, description) {
  const deadline = Date.now() + 12000
  while (!await predicate()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${description}: ${JSON.stringify(await status())}`)
    await delay(75)
  }
}

let manager, request, afterPreflight, olderReply = false
const events = []
async function start() {
  // Suppress the unrelated source-submission watcher. The idle timer, Git
  // checks and publication run on the ordinary bound checkout runtime.
  manager = createGitSyncManager({ bindingsFile, server: 'http://127.0.0.1:9', daemonId: 'local:test',
    automaticEdits: false, log: { info: message => events.push(message), warn: message => events.push(message) } })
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
      assert.ok(['project-git-remote', 'project-overleaf-idle'].includes(request.op))
      if (operation === 'push') afterPreflight?.()
      const result = request.op === 'project-overleaf-idle'
        ? await manager.configureOverleafIdle(project, params)
        : await manager.remoteOperation(project, operation, params)
      // A daemon installed before idle export supplies only the push commit.
      if (olderReply) delete result.verifiedRemoteCommit
      socket.end(`${JSON.stringify({ ok: true, result })}\n`)
    } catch (error) { socket.end(`${JSON.stringify({ ok: false, error: error.message })}\n`) }
  })
})

try {
  await new Promise(resolve => daemon.listen(daemonLifecycleSocketPath(configDir, 'test'), resolve))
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
  await start()
  const primary = await run('push', 'origin')
  assert.deepEqual(request.params, { project: 'paper', operation: 'push', name: 'origin' })
  assert.equal(primary.branch, 'tlda/paper')
  assert.equal((await status()).idle, 'off')
  await assert.rejects(manager.remoteOperation('paper', 'push', { name: 'overleaf' }), /requires the chat approving/)
  local('config', 'remote.supplement.tldaApprovalRequired', 'true')
  await assert.rejects(run('push', 'supplement', 'master'), /requires explicit push approval/)
  local('remote', 'add', 'alias', 'https://git.overleaf.com/example-project')
  await assert.rejects(run('push', 'alias', 'master'), /require the named overleaf remote/)
  local('remote', 'remove', 'alias')
  const hook = join(checkout, '.git/hooks/pre-push')
  const calls = join(root, 'hook-calls')
  const guard = `#!/bin/sh
"${process.execPath}" "${join(repo, 'bin/overleaf-pre-push.mjs')}" "$@" || exit $?
echo "$1 $TLDA_PUSH_APPROVAL_ID" >> "${calls}"
`
  const install = extra => writeFileSync(hook, guard + extra, { mode: 0o755 })
  install('')
  const tracked = commit(checkout, 'panel.pdf', 'panel bytes')
  local('tag', '-a', 'private-tag', tracked, '-m', 'tag')
  local('config', 'push.followTags', 'true')
  const initialConfig = readFileSync(join(checkout, '.git/config'), 'utf8')
  commit(checkout, 'removed.txt', 'in history')
  local('rm', 'removed.txt')
  const tip = edit('revised')
  const plan = await command(checkout, 'preflight', 'overleaf')
  assert.equal(plan.destination, bare)
  assert.equal(plan.sourceBranch, 'refs/heads/tlda/paper')
  assert.equal(plan.branch, 'master')
  assert.deepEqual(plan.files, ['other.tex', 'panel.pdf', 'paper.tex'])
  assert.deepEqual(plan.changedFiles, ['panel.pdf', 'paper.tex'])
  assert.ok(plan.historyFiles.includes('removed.txt'))
  assert.equal(head(), base)
  request = null
  await assert.rejects(push('--approval', 'yes'), /Invalid --approval reference/)
  await assert.rejects(push(), /requires the chat approving/)
  await assert.rejects(run('idle', 'overleaf', 'on'), /requires the chat approving/)
  await assert.rejects(push('--dry-run', ...approval), /preflight overleaf/)
  assert.equal(request, null)
  await assert.rejects(push('main', ...approval), /Overleaf uses master/)
  await assert.rejects(on(0), /positive whole number/)
  assert.equal(head(), base)
  const result = await push(...approval)
  assert.deepEqual(request.params, { project: 'paper', operation: 'push', name: 'overleaf', branch: 'master',
    revision: tip, approval: approval[1], remoteCommit: base, destination: bare })
  assert.equal(result.verifiedRemoteCommit, tip)
  assert.equal(head(), tip)
  assert.equal(git(bare, 'show', 'master:other.tex'), 'collaborator')
  assert.equal(git(bare, 'show', 'master:panel.pdf'), 'panel bytes')
  assert.equal(git(bare, 'for-each-ref', '--format=%(refname)'), 'refs/heads/master')
  olderReply = true
  const duplicate = await push(...approval)
  assert.equal(duplicate.state, 'unchanged')
  assert.equal(duplicate.verifiedRemoteCommit, tip)
  olderReply = false
  assert.equal(readFileSync(calls, 'utf8'), 'overleaf chat#12345\n')
  console.log('PASS manual preflight, approval, work branch → master, history, files, no tags, duplicate')

  // Dirty edits and changes after the CLI's preflight must not be swept up.
  writeFileSync(join(checkout, 'new.tex'), 'not committed')
  await assert.rejects(push(...approval), /dirty checkout/)
  local('add', 'new.tex')
  await assert.rejects(push(...approval), /dirty checkout/)
  local('commit', '-qm', 'include new file')
  afterPreflight = () => edit('newer')
  await assert.rejects(push(...approval), /changed during export/)
  afterPreflight = null
  assert.equal(head(), tip)
  local('switch', '-q', 'master')
  await assert.rejects(push(...approval), /Only refs\/heads\/tlda\/paper/)
  local('switch', '-q', 'tlda/paper')
  local('remote', 'set-url', '--push', 'overleaf', supplement)
  await assert.rejects(push(...approval), /different fetch and push destinations/)
  local('config', '--unset', 'remote.overleaf.pushurl')
  afterPreflight = () => local('remote', 'set-url', 'overleaf', supplement)
  await assert.rejects(push(...approval), /destination changed/)
  afterPreflight = null
  local('remote', 'set-url', 'overleaf', bare)
  assert.equal(head(supplement), base)

  // Hold a real push at the hook, ask for a duplicate, then edit while the
  // immutable object is already in transit. The later work stays local.
  const started = join(root, 'started')
  const release = join(root, 'release')
  install(`touch "${started}"
"${process.execPath}" -e 'const fs=require("node:fs"); const t=Date.now(); setInterval(()=>{if(fs.existsSync(process.argv[1]))process.exit(0); if(Date.now()-t>15000)process.exit(1)},50)' "${release}"
`)
  const frozen = head(checkout)
  const pending = push(...approval)
  await until(() => existsSync(started), 'first push to enter the hook')
  try {
    await assert.rejects(push(...approval), /already has an Overleaf operation/)
    writeFileSync(join(checkout, 'paper.tex'), 'later edit')
  } finally { writeFileSync(release, '') }
  const sent = await pending
  assert.equal(sent.state, 'new-edits')
  assert.equal(sent.verifiedRemoteCommit, frozen)
  assert.equal(head(), frozen)
  assert.equal(git(bare, 'show', 'master:paper.tex'), 'newer')
  assert.equal(readFileSync(join(checkout, 'paper.tex'), 'utf8'), 'later edit')
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 2)
  install('')
  console.log('PASS dirty, staged, wrong source, destination drift, concurrent CLI, post-dispatch edit')

  const retry = edit('later edit')
  const deny = join(bare, 'hooks/pre-receive')
  const rejectPush = () => writeFileSync(deny, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  rejectPush()
  await assert.rejects(push(...approval), /push rejected/)
  assert.equal(head(), frozen)
  assert.equal(head(checkout), retry)
  assert.equal((await status()).last.state, 'stopped')
  rmSync(deny)
  assert.equal((await push(...approval)).verifiedRemoteCommit, retry)
  assert.equal(git(bare, 'rev-list', '--count', `${frozen}..master`), '1')
  // Restore by a new reviewed revert. Both commits remain in history.
  local('revert', '--no-edit', retry)
  const restored = head(checkout)
  assert.equal((await push(...approval)).verifiedRemoteCommit, restored)
  assert.equal(git(bare, 'rev-parse', 'master^{tree}'), local('rev-parse', `${frozen}^{tree}`))
  assert.equal(git(bare, 'rev-parse', 'master^'), retry)
  console.log('PASS failed push, retry of same commit, non-destructive restore')

  const defaultOn = await run('idle', 'overleaf', 'on', '--approval', 'chat#23456')
  assert.equal(defaultOn.idleSeconds, 3600)
  assert.ok(!Object.hasOwn(manager.bindingRecords()[0], 'overleafIdle'))
  assert.equal((await off()).idle, 'off')
  edit('idle candidate')
  await on(2)
  await delay(1050)
  const second = edit('quiet interval restarts')
  const changedAt = Date.now()
  await delay(1250)
  assert.equal(head(), restored, 'original idle deadline elapsed but the new one did not')
  await until(() => head() === second, 'idle push after reset')
  assert.ok(Date.now() - changedAt >= 2000)
  await until(() => events.some(line => line.includes(`→ ${second.slice(0, 12)} verified`)), 'reset readback')
  assert.match(readFileSync(calls, 'utf8'), /overleaf chat#23456/)
  assert.equal((await status()).last.state, 'published')
  assert.equal((await off()).idle, 'off')
  assert.equal(JSON.parse(readFileSync(bindingsFile)).paper.overleafIdle, null)
  console.log('PASS default off, opt-in 3600s default, observed timer reset, idle guarded push and disable')

  const dirtyTip = edit('wait until clean')
  await on()
  writeFileSync(join(checkout, 'paper.tex'), 'not ready')
  await until(() => events.some(line => line.includes(' dirty ')), 'dirty notice')
  await delay(1250)
  assert.equal(head(), second)
  writeFileSync(join(checkout, 'paper.tex'), 'wait until clean')
  await until(() => head() === dirtyTip, 'clean quiet interval')
  await until(() => events.some(line => line.includes(`→ ${dirtyTip.slice(0, 12)} verified`)), 'idle readback')
  await manager.closeAll()
  await start()
  assert.equal((await status()).idle, 'on')
  const afterRestart = edit('restart')
  await until(() => head() === afterRestart, 'restart with scoped approval')
  await until(() => events.some(line => line.includes(`→ ${afterRestart.slice(0, 12)} verified`)), 'readback after restart')
  local('remote', 'set-url', 'overleaf', supplement)
  edit('not for supplement')
  const stopped = () => JSON.parse(readFileSync(bindingsFile)).paper.overleafIdle?.stopped
  await until(stopped, 'idle pause on changed URL')
  assert.match((await status()).last.detail, /destination changed/)
  assert.equal(head(supplement), base)
  local('remote', 'set-url', 'overleaf', bare)
  await on()
  git(bare, 'branch', 'other', 'master')
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/other')
  await until(stopped, 'idle pause on default branch change')
  assert.match(stopped(), /Overleaf uses other/)
  assert.equal(head(), afterRestart)
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/master')
  git(bare, 'branch', '-d', 'other')
  rejectPush()
  await on()
  await until(stopped, 'idle failure')
  assert.match(stopped(), /push rejected/)
  rmSync(deny)
  await manager.closeAll()
  await start()
  assert.equal((await status()).idle, 'paused')
  assert.equal(head(), afterRestart)
  await on()
  const retryTip = head(checkout)
  await until(() => head() === retryTip, 'idle retry')
  await until(() => events.some(line => line.includes(`→ ${retryTip.slice(0, 12)} verified`)), 'retry readback')
  assert.equal(git(bare, 'rev-list', '--count', `${afterRestart}..master`), '1')
  console.log('PASS dirty idle hold, restart, URL and default-branch pins, durable failure pause and explicit retry')

  // Only the independent collaborator clone writes via its own origin.
  git(peer, 'pull', '--ff-only', 'origin', 'master')
  const beforePeer = head()
  const incoming = commit(peer, 'other.tex', 'collaborator revision')
  git(peer, 'push', 'origin', 'master')
  await until(stopped, 'incoming idle pause')
  assert.match(stopped(), /collaborator commits ahead/)
  await assert.rejects(push(...approval), /collaborator commits ahead.*remote pull overleaf/)
  assert.equal(head(checkout), beforePeer)
  assert.equal(head(), incoming)
  await off()
  await run('pull', 'overleaf')
  assert.equal(request.params.branch, 'master')
  assert.equal(head(checkout), incoming)
  const diverged = edit('local content')
  await on()
  const theirEdit = commit(peer, 'other.tex', 'collaborator kept')
  git(peer, 'push', 'origin', 'master')
  await until(stopped, 'divergence idle pause')
  assert.match(stopped(), /diverged history/)
  await assert.rejects(push(...approval), /diverged history/)
  assert.equal(head(), theirEdit)
  assert.equal(head(checkout), diverged)
  assert.equal(local('status', '--porcelain'), '')
  await off()
  await run('pull', 'overleaf')
  assert.equal((await push(...approval)).verifiedRemoteCommit, head(checkout))
  assert.equal(git(bare, 'show', 'master:other.tex'), 'collaborator kept')
  assert.equal(git(bare, 'show', 'master:paper.tex'), 'local content')
  console.log('PASS collaborator-only and diverged stops, explicit pull after review, both files preserved')

  const final = edit('race readback')
  writeFileSync(join(bare, 'hooks/post-receive'), `#!/bin/sh
next=$(git commit-tree HEAD^{tree} -p HEAD -m raced)
git update-ref refs/heads/master "$next" HEAD
`, { mode: 0o755 })
  await assert.rejects(push(...approval), /Overleaf now reports master/)
  assert.equal(git(bare, 'rev-parse', 'master^'), final)
  assert.equal(head(supplement), base)
  assert.equal(readFileSync(join(checkout, '.git/config'), 'utf8'), initialConfig)
  console.log('PASS post-push remote race detected, supplemental remote and Git config unchanged')
} finally {
  await manager?.closeAll()
  await new Promise(resolve => daemon.close(resolve))
  rmSync(root, { recursive: true, force: true })
}
