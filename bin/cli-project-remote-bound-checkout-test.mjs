#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createGitRemotes } from '../shared/git-remotes.mjs'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'

const repo = join(import.meta.dirname, '..')
const root = mkdtempSync(join(tmpdir(), 'tlda-cli-project-remote-'))
const checkout = join(root, 'paper')
const configDir = join(root, 'config')
const outsideCheckout = join(root, 'outside-checkout')
mkdirSync(configDir, { recursive: true })
mkdirSync(outsideCheckout)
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

let request = null
let afterOperation
const socketPath = daemonLifecycleSocketPath(configDir, 'test')
const daemon = createServer({ allowHalfOpen: true }, socket => {
  let raw = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => { raw += chunk })
  socket.on('end', async () => {
    request = JSON.parse(raw)
    const { name, operation, branch, revision } = request.params
    const result = name === 'overleaf'
      ? await createGitRemotes({ sourceDir: checkout })[operation](name, branch, revision)
      : { remote: 'origin', branch: 'bound-branch', commit: 'abc123' }
    afterOperation?.()
    socket.end(`${JSON.stringify({ ok: true, result })}\n`)
  })
})

try {
  await new Promise(resolve => daemon.listen(socketPath, resolve))
  const child = spawn(process.execPath, [join(repo, 'cli/tlda.mjs'), '--env', 'test', 'project', 'remote', 'push', 'origin', '--project', 'paper'], {
    cwd: outsideCheckout,
    env: { ...process.env, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const status = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`CLI timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    }, 10_000)
    child.on('error', reject)
    child.on('exit', code => { clearTimeout(timer); resolve(code) })
  })

  assert.equal(status, 0, stderr)
  assert.equal(request.op, 'project-git-remote')
  assert.deepEqual(request.params, { project: 'paper', operation: 'push', name: 'origin' })
  assert.match(stdout, /"branch": "bound-branch"/)

  // Verify --approval forwards normalized chat#<id> to project-git-remote.
  request = null
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const peer = join(root, 'peer')
  git(root, 'init', '-q', '-b', 'master', peer)
  const commit = dir => git(dir, '-c', 'user.name=Reader', '-c', 'user.email=reader@example.org', 'commit', '--allow-empty', '-qm', 'edit')
  commit(peer)
  git(root, 'clone', '-q', '-o', 'overleaf', peer, checkout)
  git(checkout, 'switch', '-qc', 'tlda/paper')
  git(peer, 'config', 'receive.denyCurrentBranch', 'updateInstead')
  commit(checkout)
  writeFileSync(join(configDir, 'source-bindings.test.json'), JSON.stringify({ paper: { sourceDir: checkout } }))
  const tip = git(checkout, 'rev-parse', 'HEAD')
  const cli = promisify(execFile)
  const run = (...args) => cli(process.execPath, [join(repo, 'cli/tlda.mjs'), '--env', 'test', 'project', 'remote', ...args, '--project', 'paper'], {
    cwd: outsideCheckout, env: { ...process.env, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'test' }, timeout: 15000,
  })
  const approval = ['--approval', 'chat#11285973']
  const push = (...args) => run('push', 'overleaf', ...args)
  const result = await push(...approval)
  assert.deepEqual(request.params, { project: 'paper', operation: 'push', name: 'overleaf', branch: 'master', revision: tip, approval: approval[1] })
  assert.equal(JSON.parse(result.stdout).verifiedRemoteCommit, tip)
  assert.equal(git(peer, 'rev-parse', 'master'), tip)
  assert.equal(git(peer, 'branch', '--list', 'tlda/*'), '')

  // Verify invalid --approval fails before calling the daemon.
  request = null
  await assert.rejects(push('--approval', 'yes'), /Invalid --approval reference/)
  await assert.rejects(push(), /requires the chat approving/)
  await assert.rejects(push('main', ...approval), /Overleaf uses master/)
  commit(peer)
  await assert.rejects(push(...approval), /remote pull overleaf/)
  assert.equal(request, null)
  await run('pull', 'overleaf')
  assert.equal(request.params.branch, 'master')
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), git(peer, 'rev-parse', 'master'))
  commit(checkout)
  afterOperation = () => commit(peer)
  await assert.rejects(push(...approval), /Overleaf now reports master/)
  assert.equal(git(peer, 'rev-parse', 'master^'), git(checkout, 'rev-parse', 'HEAD'))
  request = null
  git(checkout, 'remote', 'set-url', '--push', 'overleaf', join(root, 'another-project'))
  await assert.rejects(push(...approval), /different fetch and push destinations/)
  assert.equal(request, null)
} finally {
  await new Promise(resolve => daemon.close(resolve))
  rmSync(root, { recursive: true, force: true })
}
