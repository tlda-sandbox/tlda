/**
 * **A project rename moves its sandbox branch, and deletes nothing else.**
 *
 * The sandbox push never sends a branch deletion. A project rename is the one
 * deletion it makes: after the local rename, the sandbox worker's `rename`
 * operation pushes `tlda/<new>` and deletes `tlda/<old>` on each sandbox
 * remote. The old branch goes only when its remote tip is already in the new
 * branch, leased on that tip, and not excluded for another pusher; and only
 * once the local rename has finished.
 *
 * The real worker runs against a real bare repository. Only GitHub is
 * replaced: its sandbox URL is rewritten to the bare repository for `push`
 * and `ls-remote`, and the App token request is answered locally.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { generateKeyPairSync } from 'node:crypto'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createGitSyncManager } from './git-sync-manager.mjs'

const execFile = promisify(execFileCb)
const entry = fileURLToPath(new URL('./sandbox-push.mjs', import.meta.url))
const installer = fileURLToPath(new URL('../bin/install-sandbox-push.mjs', import.meta.url))
const SANDBOX = 'https://github.com/tlda-sandbox/example.git'
const UNRESTRICTED = 'https://github.com/tlda-sandbox/unrestricted.git'
const ONLY = 'remote.sandbox.tldaSandboxPushOnly'
const OLD = 'refs/heads/tlda/alpha-item'
const NEW = 'refs/heads/tlda/gamma-item'

const transport = `
import childProcess from 'node:child_process'
import { promisify } from 'node:util'
import { syncBuiltinESMExports } from 'node:module'
const original = childProcess.execFile
childProcess.execFile = function(file, args, ...rest) {
  if (file === 'git' && (args.includes('push') || args.includes('ls-remote'))) {
    args = args.map(arg => arg === ${JSON.stringify(SANDBOX)} ? process.env.TEST_BARE_REMOTE
      : arg === ${JSON.stringify(UNRESTRICTED)} ? process.env.TEST_UNRESTRICTED_REMOTE : arg)
  }
  return original.call(this, file, args, ...rest)
}
childProcess.execFile[promisify.custom] = (...args) => new Promise((resolve, reject) => {
  childProcess.execFile(...args, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stdout, stderr }))
    else resolve({ stdout, stderr })
  })
})
syncBuiltinESMExports()
if (process.env.TEST_HOOK_RUN) process.on('exit', code => console.log('sandbox hook finished ' + code))
globalThis.fetch = async (url, options = {}) => {
  const route = new URL(url).pathname
  if (route === '/repos/tlda-sandbox/example' && options.method === 'PATCH') {
    if (process.env.TEST_REFUSE_DEFAULT) return { ok: false, status: 403, json: async () => ({ message: 'Resource not accessible' }) }
    const { default_branch, ...rest } = JSON.parse(options.body)
    if (Object.keys(rest).length || options.headers.Authorization !== 'Bearer fake-token') throw new Error('Unexpected repository change')
    childProcess.execFileSync('git', ['--git-dir', process.env.TEST_BARE_REMOTE, 'symbolic-ref', 'HEAD', 'refs/heads/' + default_branch])
    return { ok: true, status: 200, json: async () => ({ default_branch }) }
  }
  if (route === '/app/installations') return { ok: true, json: async () => [{ id: 1, account: { login: 'tlda-sandbox' } }] }
  if (route === '/app/installations/1/access_tokens') return { ok: true, json: async () => ({ token: 'fake-token', permissions: { contents: 'write' } }) }
  throw new Error('Unexpected external request: ' + url)
}
`

async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'tlda-sandbox-rename-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const repo = path.join(root, 'course')
  const bare = path.join(root, 'sandbox.git')
  const git = async (cwd, ...args) => (await execFile('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })).stdout.trim()
  await git(root, 'init', '-q', '--bare', bare)
  await git(root, 'init', '-q', '-b', 'tlda/alpha-item', repo)
  await git(repo, 'config', 'user.name', 'fixture')
  await git(repo, 'config', 'user.email', 'fixture@example.invalid')
  await git(repo, 'commit', '-q', '--allow-empty', '-m', 'alpha work')
  await git(repo, 'branch', 'unrelated')
  await git(repo, 'remote', 'add', 'sandbox', SANDBOX)
  // The sandbox already holds the old work branch and an unrelated branch.
  for (const branch of ['tlda/alpha-item', 'unrelated']) await git(repo, 'push', '-q', bare, `refs/heads/${branch}:refs/heads/${branch}`)
  const credentials = path.join(root, 'app')
  await fs.mkdir(credentials)
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  await fs.writeFile(path.join(credentials, 'tlda-sandbox.app-id'), '1')
  await fs.writeFile(path.join(credentials, 'tlda-sandbox.pem'), privateKey, { mode: 0o600 })
  const preload = path.join(root, 'transport.mjs')
  await fs.writeFile(preload, transport)
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'file', TLDA_GITHUB_CREDENTIAL_DIR: credentials, TEST_BARE_REMOTE: bare }
  const worker = async (operation, args, stdin = '', extra = {}) => {
    const command = execFile(process.execPath, ['--import', preload, entry, operation, ...args], { cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...env, ...extra } })
    command.child.stdin.end(stdin)
    const result = await command
    return result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  const sandboxBranches = async (remote = bare) => (await git(root, '--git-dir', remote, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).split('\n').filter(Boolean)
  const common = path.join(repo, '.git')
  async function installHooks(unrestricted = '') {
    const hooks = path.join(common, 'hooks')
    await git(repo, 'config', '--local', 'core.hooksPath', hooks)
    await execFile(process.execPath, [installer, repo], { env })
    const hookEnv = { ...env, NODE_OPTIONS: `--import=${pathToFileURL(preload)}`,
      TEST_HOOK_RUN: '1', TEST_UNRESTRICTED_REMOTE: unrestricted }
    const log = path.join(common, 'sandbox-push.log')
    let completed = 0
    return {
      hooks,
      async run(...args) {
        await execFile('git', ['-C', repo, ...args], { env: hookEnv })
        const deadline = Date.now() + 10000
        let output = ''
        while (Date.now() < deadline) {
          output = await fs.readFile(log, 'utf8').catch(error => {
            if (error.code === 'ENOENT') return ''
            throw error
          })
          const exits = output.match(/^sandbox hook finished \d+$/gm) || []
          if (exits.length > completed) {
            assert.deepEqual(exits.slice(completed++), ['sandbox hook finished 0'], output)
            return
          }
          await delay(25)
        }
        assert.fail(`The hook worker did not finish after git ${args.join(' ')}. Log: ${output}`)
      },
    }
  }
  return { root, repo, bare, git, worker, sandboxBranches, common, installHooks }
}

// The local rename, as daemon/project-name-rename.mjs leaves it.
async function renameLocally(s) {
  await s.git(s.repo, 'branch', '-m', 'tlda/alpha-item', 'tlda/gamma-item')
  return s.git(s.repo, 'rev-parse', 'HEAD')
}

test('the rename pushes the new branch and deletes the old one on the sandbox', async t => {
  const s = await setup(t)
  const tip = await renameLocally(s)
  const before = await s.sandboxBranches()
  assert.ok(before.includes(`refs/heads/tlda/alpha-item ${tip}`), 'positive control: the sandbox held the old branch')
  const reports = await s.worker('rename', [s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'])
  assert.deepEqual(reports.map(report => report.state), ['pushing', 'pushed', 'deleted'])
  assert.deepEqual(await s.sandboxBranches(), [`refs/heads/tlda/gamma-item ${tip}`, before.find(line => line.startsWith('refs/heads/unrelated '))])
})

test('an old branch with work the new branch lacks is kept, and so is everything when the local rename is unfinished', async t => {
  const s = await setup(t)
  // Someone else's commit reached the sandbox's old branch.
  const other = path.join(s.root, 'other')
  await s.git(s.root, 'clone', '-q', '-b', 'tlda/alpha-item', s.bare, other)
  await s.git(other, '-c', 'user.name=o', '-c', 'user.email=o@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'remote-only work')
  await s.git(other, 'push', '-q', 'origin', 'tlda/alpha-item')
  const remoteOnly = await s.git(other, 'rev-parse', 'HEAD')
  const unfinished = await s.worker('rename', [s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'])
  assert.equal(unfinished[0].state, 'skipped')
  assert.match(unfinished[0].detail, /local rename is not finished: refs\/heads\/tlda\/alpha-item is [0-9a-f]{40} and refs\/heads\/tlda\/gamma-item is absent/)
  await renameLocally(s)
  const reports = await s.worker('rename', [s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'])
  const kept = reports.find(report => report.oldRef)
  assert.equal(kept.state, 'failed')
  assert.ok(kept.detail.includes(`Kept: the remote's refs/heads/tlda/alpha-item is at ${remoteOnly}`), kept.detail)
  assert.ok((await s.sandboxBranches()).includes(`refs/heads/tlda/alpha-item ${remoteOnly}`), 'the old branch and its work stay')
})

test('an excluded old branch is left to its owner', async t => {
  const s = await setup(t)
  await s.git(s.repo, 'config', '--add', 'remote.sandbox.tldaSandboxPushExclude', 'refs/heads/tlda/alpha-*')
  const tip = await renameLocally(s)
  const reports = await s.worker('rename', [s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'])
  assert.deepEqual(reports.map(report => report.state), ['legacy-owned'])
  assert.ok((await s.sandboxBranches()).includes(`refs/heads/tlda/alpha-item ${tip}`))
})

test('a rename keeps the old sandbox ref when the replacement is outside the selection or excluded', async t => {
  const s = await setup(t)
  await renameLocally(s)
  const before = await s.sandboxBranches()
  for (const other of ['refs/heads/tlda/elsewhere', 'not a ref']) {
    await s.git(s.repo, 'config', ONLY, other)
    const [skipped, ...rest] = await s.worker('rename', [s.common, OLD, NEW])
    assert.deepEqual([skipped.state, skipped.operation, rest], ['skipped', 'rename', []])
    assert.match(skipped.detail, /^Not renamed: this remote is restricted to /)
    assert.equal(await s.git(s.repo, 'config', ONLY), other)
  }
  assert.deepEqual(await s.sandboxBranches(), before)

  await s.git(s.repo, 'config', '--unset', ONLY)
  await s.git(s.repo, 'config', 'remote.sandbox.tldaSandboxPushExclude', NEW)
  const reports = await s.worker('rename', [s.common, OLD, NEW])
  assert.deepEqual(reports.map(report => report.state), ['legacy-owned'])
  assert.deepEqual(await s.sandboxBranches(), before)

  await s.git(s.repo, 'config', ONLY, OLD)
  await s.worker('rename', [s.common, OLD, NEW])
  assert.equal(await s.git(s.repo, 'config', ONLY), OLD, 'an excluded replacement leaves the restriction alone')
  assert.deepEqual(await s.sandboxBranches(), before)
})

test('a remote restricted to the renamed branch follows it, and a re-run finishes a stopped one', async t => {
  for (const restriction of [OLD, NEW]) {
    const s = await setup(t)
    const tip = await renameLocally(s)
    const unrelated = (await s.sandboxBranches()).find(line => line.startsWith('refs/heads/unrelated '))
    await s.git(s.repo, 'config', ONLY, restriction)
    await s.git(s.repo, 'config', 'remote.sandbox.push', `${restriction}:${restriction}`)
    const reports = await s.worker('rename', [s.common, OLD, NEW])
    assert.deepEqual(reports.map(report => report.state), ['pushing', 'pushed', 'deleted'])
    assert.equal(await s.git(s.repo, 'config', '--get-all', ONLY), NEW)
    assert.equal(await s.git(s.repo, 'config', '--get-all', 'remote.sandbox.push'), `${NEW}:${NEW}`)
    assert.deepEqual(await s.sandboxBranches(), [`${NEW} ${tip}`, unrelated])
  }
})

test('the new branch replaces the old one as the repository default, and a refusal leaves both as they were', async t => {
  const s = await setup(t)
  const tip = await renameLocally(s)
  const head = () => s.git(s.root, '--git-dir', s.bare, 'symbolic-ref', 'HEAD')
  await s.git(s.root, '--git-dir', s.bare, 'symbolic-ref', 'HEAD', OLD)
  const refused = await s.worker('rename', [s.common, OLD, NEW], '', { TEST_REFUSE_DEFAULT: '1' })
  assert.deepEqual(refused.map(report => report.state), ['pushing', 'pushed', 'failed'])
  assert.match(refused.at(-1).detail, /^Kept: refs\/heads\/tlda\/alpha-item is the repository's default branch, .*HTTP 403: Resource not accessible$/)
  assert.equal(await head(), OLD)
  assert.ok((await s.sandboxBranches()).includes(`${OLD} ${tip}`))

  const reports = await s.worker('rename', [s.common, OLD, NEW])
  assert.deepEqual(reports.map(report => report.state), ['pushing', 'pushed', 'default-branch', 'deleted'])
  assert.equal(await head(), NEW)
  assert.ok(!(await s.sandboxBranches()).some(line => line.startsWith(`${OLD} `)))
  assert.doesNotMatch(JSON.stringify([...refused, ...reports]), /fake-token/)
})

test('another default branch is left alone', async t => {
  const s = await setup(t)
  await renameLocally(s)
  await s.git(s.root, '--git-dir', s.bare, 'symbolic-ref', 'HEAD', 'refs/heads/unrelated')
  const reports = await s.worker('rename', [s.common, OLD, NEW])
  assert.deepEqual(reports.map(report => report.state), ['pushing', 'pushed', 'deleted'])
  assert.equal(await s.git(s.root, '--git-dir', s.bare, 'symbolic-ref', 'HEAD'), 'refs/heads/unrelated')
})

test('the old branch stays when the new one did not reach the remote', async t => {
  const s = await setup(t)
  await renameLocally(s)
  const before = await s.sandboxBranches()
  await fs.writeFile(path.join(s.bare, 'hooks', 'pre-receive'), '#!/bin/sh\ngrep -q gamma-item && exit 1\nexit 0\n', { mode: 0o755 })
  const reports = await s.worker('rename', [s.common, OLD, NEW])
  assert.deepEqual(reports.map(report => report.state), ['pushing', 'failed', 'failed'])
  assert.match(reports.at(-1).detail, /^Kept: refs\/heads\/tlda\/gamma-item is not on the remote/)
  assert.deepEqual(await s.sandboxBranches(), before)
})

test('installed Git hooks push the exact selection and leave an unrestricted remote independent', async t => {
  const s = await setup(t)
  const unrestricted = path.join(s.root, 'unrestricted.git')
  await s.git(s.root, 'init', '-q', '--bare', unrestricted)
  await s.git(s.repo, 'remote', 'add', 'unrestricted', UNRESTRICTED)
  await s.git(s.repo, 'config', ONLY, OLD)
  await s.git(s.repo, 'config', 'push.followTags', 'true')
  await s.git(s.repo, 'tag', '-a', 'release', '-m', 'annotated tag')
  const hook = await s.installHooks(unrestricted)
  const transaction = path.join(hook.hooks, 'reference-transaction')
  await fs.chmod(transaction, 0o644)
  await hook.run('commit', '-q', '--allow-empty', '-m', 'selected post-commit')
  const selected = await s.git(s.repo, 'rev-parse', 'HEAD')
  const unrelated = await s.git(s.repo, 'rev-parse', 'unrelated')
  assert.equal(await s.git(unrestricted, 'tag', '--list'), 'release')
  assert.equal(await s.git(s.bare, 'tag', '--list'), '')
  await s.git(s.repo, 'switch', '-q', '-c', 'main')
  await hook.run('commit', '-q', '--allow-empty', '-m', 'main post-commit')
  const main = await s.git(s.repo, 'rev-parse', 'HEAD')
  assert.deepEqual(await s.sandboxBranches(), [`${OLD} ${selected}`, `refs/heads/unrelated ${unrelated}`])
  assert.deepEqual(await s.sandboxBranches(unrestricted), [`refs/heads/main ${main}`, `${OLD} ${selected}`])

  await fs.chmod(transaction, 0o755)
  await hook.run('update-ref', OLD, main)
  const nearMatch = `${OLD}-extra`
  await hook.run('update-ref', nearMatch, main)
  assert.deepEqual(await s.sandboxBranches(), [`${OLD} ${main}`, `refs/heads/unrelated ${unrelated}`])
  assert.deepEqual(await s.sandboxBranches(unrestricted), [`refs/heads/main ${main}`, `${OLD} ${main}`, `${nearMatch} ${main}`])
})

test('installed hooks block empty, malformed and repeated selections and honor a legacy exclusion', async t => {
  const s = await setup(t)
  const hook = await s.installHooks()
  const before = await s.sandboxBranches()
  const tree = await s.git(s.repo, 'rev-parse', 'HEAD^{tree}')
  const cases = [
    { values: [''], ref: OLD },
    { values: [` ${OLD}`], ref: OLD },
    { values: ['refs/heads/tlda/*'], ref: OLD },
    { values: ['refs/heads/main'], ref: 'refs/heads/main' },
    { values: [OLD, OLD], ref: OLD },
    { values: [OLD], ref: OLD, exclusion: 'refs/heads/tlda/*' },
  ]
  for (const { values, ref, exclusion } of cases) {
    await s.git(s.repo, 'config', '--replace-all', ONLY, values[0])
    for (const value of values.slice(1)) await s.git(s.repo, 'config', '--add', ONLY, value)
    if (exclusion) await s.git(s.repo, 'config', 'remote.sandbox.tldaSandboxPushExclude', exclusion)
    const tip = await s.git(s.repo, 'commit-tree', tree, '-p', 'HEAD', '-m', `selection ${JSON.stringify(values)}`)
    await hook.run('update-ref', ref, tip)
    assert.deepEqual(await s.sandboxBranches(), before, JSON.stringify({ values, exclusion }))
  }
})

test('an ordinary branch deletion is still never pushed', async t => {
  const s = await setup(t)
  const tip = await s.git(s.repo, 'rev-parse', 'unrelated')
  await s.git(s.repo, 'branch', '-D', 'unrelated')
  const reports = await s.worker('push', [s.common], `${tip} ${'0'.repeat(40)} refs/heads/unrelated\n`)
  assert.deepEqual(reports, [])
  assert.ok((await s.sandboxBranches()).includes(`refs/heads/unrelated ${tip}`))
})

test('the daemon starts the sandbox rename after a finished local rename, and only then', async t => {
  const s = await setup(t)
  const launched = []
  const manager = createGitSyncManager({ bindingsFile: path.join(s.root, 'bindings.json'), daemonId: 'test:test', server: 'http://127.0.0.1:9',
    log: { info() {}, warn() {}, error() {} }, followSandboxRename: async (...args) => { launched.push(args); return { launched: true } } })
  t.after(() => manager.closeAll())
  manager.bindSource('alpha-item', s.repo, { documentRoots: ['main.md'] })
  await assert.rejects(manager.renameProjectName('alpha-item', 'Not A Name'), /is not a project name/)
  assert.deepEqual(launched, [], 'a refused rename starts nothing')
  const result = await manager.renameProjectName('alpha-item', 'gamma-item')
  assert.deepEqual(launched, [[s.repo, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item']])
  assert.deepEqual(result.sandbox, { launched: true })
})

test('the launcher starts the worker detached on the common Git directory, and only with a sandbox remote', async t => {
  const { launchSandboxRename } = await import('./sandbox-push.mjs')
  const s = await setup(t)
  const spawned = []
  const spawnImpl = (file, args, options) => { spawned.push({ file, args, detached: options.detached }); return { unref() {} } }
  const result = await launchSandboxRename(s.repo, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item', { spawnImpl })
  assert.equal(result.launched, true)
  assert.equal(result.log, path.join(s.common, 'sandbox-push.log'))
  assert.deepEqual(spawned, [{ file: process.execPath, args: [entry, 'rename', s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'], detached: true }])
  await s.git(s.repo, 'remote', 'remove', 'sandbox')
  assert.deepEqual(await launchSandboxRename(s.repo, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item', { spawnImpl }), { launched: false })
  assert.equal(spawned.length, 1)
})
