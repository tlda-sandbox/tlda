import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, mkdtemp, mkdir, readFile, realpath, readdir, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { readDaemonConfigForCwd } from '../agent-launch/permission-ledger.mjs'
import { createGitHttpHandler } from '../server/lib/git-http.mjs'
import { createAgentCapGate, NO_CAP } from './agent-cap.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { createLaunchPressureThrottle, parseHostMemoryPressure } from './launch-pressure-throttle.mjs'
import { createDaemonMintCore } from './mint-core.mjs'
import { resolveMintCwd } from './mint-cwd.mjs'
import { MintStore } from './mint-store.mjs'
import { checkoutDestination, linkMintCheckout } from './mint-checkout.mjs'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

for (const change of ['relinked', 'binding ID changed', 'folder changed', 'unchanged']) {
  test(`Mint after a memory hold with the confirmed checkout ${change}`, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'mint-held-')))
    const sourceSync = createGitSyncManager({
      bindingsFile: join(root, 'bindings.json'), daemonId: 'target', server: 'https://example.org', automaticEdits: false,
    })
    const store = new MintStore(join(root, 'mint.sqlite'), { defaultEnvName: 'testing' })
    t.after(async () => {
      store.close()
      await sourceSync.closeAll()
      await rm(root, { recursive: true, force: true })
    })
    const project = 'article'
    const cwd = join(root, 'first')
    const other = join(root, 'second')
    await mkdir(cwd)
    await mkdir(other)
    const { bindingId } = sourceSync.bindSource(project, cwd)
    let pressure = '4'
    const throttle = createLaunchPressureThrottle({
      probePressure: async () => parseHostMemoryPressure(pressure),
      sleep: async () => {
        if (change !== 'unchanged') {
          sourceSync.unbindSource(project, cwd)
          if (change === 'relinked') sourceSync.bindSource(project, other)
          if (change === 'binding ID changed') sourceSync.bindSource(project, cwd, { bindingId: 'replacement' })
          if (change === 'folder changed') sourceSync.bindSource(project, other, { bindingId })
        }
        pressure = '1'
      },
    })
    const gate = createAgentCapGate({ readCap: () => NO_CAP, launchThrottle: throttle })
    const launches = []
    const core = createDaemonMintCore({
      store,
      getProjectSourceDir: sourceSync.getSourceDir,
      onBeforeLaunch: launch => gate.reserve('mint', launch),
      launchProcess: async launch => {
        launches.push(launch.cwd)
        return { tmux_session: 'fleet-article', session_id: 'observed' }
      },
      bindSeat: async () => {},
    })
    const mint = core.mint({ fleet_id: 'fleet:article', project, checkoutBindingId: bindingId, launch: { cwd } })
    if (change === 'unchanged') {
      assert.ok((await mint).joinedAt)
      assert.deepEqual(launches, [cwd])
    } else {
      await assert.rejects(mint, /Choose the project again/)
      assert.deepEqual(launches, [])
    }
    assert.equal(pressure, '1', 'the launch waited for admission')
  })
}

test('Mint fetches the shown source over daemon Git and links one watched checkout', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mint-checkout-')))
  const dir = join(root, 'work')
  const repo = join(root, 'hosted')
  const daemonConfigFile = join(root, 'daemon.yaml')
  const project = 'article'
  const sourceDir = join(dir, project)
  await mkdir(repo)
  await mkdir(dir)
  const app = express()
  let authorized = false
  let requests = 0
  app.use((req, res, next) => { requests++; next() })
  app.use(createGitHttpHandler({
    resolveIdentity: token => authorized && token === 'local-test-token' ? { role: 'rw' } : null,
    repositoryForProject: async name => {
      assert.equal(name, project)
      return { gitDir: join(repo, '.git') }
    },
    uploadPackOnly: true,
  }))
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const sourceSync = createGitSyncManager({ bindingsFile: join(root, 'bindings.json'), daemonId: 'target',
    server: origin, token: 'local-test-token', automaticEdits: false })
  t.after(async () => {
    await sourceSync.closeAll()
    await new Promise(resolve => server.close(resolve))
    await rm(root, { force: true, recursive: true })
  })
  git(repo, 'init', '-q', '-b', 'main')
  const commit = () => {
    git(repo, 'add', '-A')
    git(repo, '-c', 'user.name=Example', '-c', 'user.email=test@example.org', 'commit', '-qm', 'revision')
    git(repo, 'update-ref', 'refs/tlda/source/article', 'HEAD')
    return git(repo, 'rev-parse', 'HEAD')
  }
  await writeFile(join(repo, 'paper.tex'), 'article')
  const params = { project, revision: commit(), documentRoots: ['paper.tex'], operationId: 'test-mint' }
  const deps = {
    sourceSync, daemonConfigFile,
    checkPermission(cwd) { assert.equal(cwd, sourceDir) },
    checkLaunch(cwd) {
      const config = readDaemonConfigForCwd(cwd, daemonConfigFile)
      assert.equal(config.default, 'local')
      assert.equal(config.agentConfigDir, join(root, 'lanes/math'))
    },
    async linkSource({ project, sourceDir, documentRoots }) {
      const binding = sourceSync.bindingStatus(project, sourceDir).binding || sourceSync.bindSource(project, sourceDir, { documentRoots })
      await sourceSync.watchAcceptedCheckout(project, sourceDir)
      return binding
    },
  }
  const attempt = (options = {}) => linkMintCheckout(params, { ...deps, ...options })
  await writeFile(daemonConfigFile, '{}')
  await assert.rejects(checkoutDestination(params, daemonConfigFile), /projectCloneRoot/)
  await writeFile(daemonConfigFile, JSON.stringify({
    machineId: 'target', projectCloneRoot: dir, profiles: { local: {}, other: {} }, default: 'other',
    accounts: { claude: { default: 'lab', values: { lab: { configRoot: join(root, 'lanes'), token: join(root, 'token') } } } },
  }))
  await writeFile(join(dir, '.tlda-daemon.yaml'), 'default: local\nagentConfigDir: /example/base\n')
  const config = await readFile(daemonConfigFile, 'utf8')
  const nested = join(repo, 'nested')
  await mkdir(nested)
  await symlink(nested, join(root, 'alias'))
  await writeFile(daemonConfigFile, JSON.stringify({ ...JSON.parse(config), projectCloneRoot: join(root, 'alias') }))
  await assert.rejects(attempt(), /inside the Git repository/)
  assert.deepEqual(await readdir(nested), [])
  await writeFile(daemonConfigFile, config)
  await assert.rejects(attempt({ checkPermission() { throw new Error('no grant') } }), /no grant/)
  assert.equal(requests, 0)
  assert.deepEqual(await readdir(dir), ['.tlda-daemon.yaml'])
  await assert.rejects(attempt(), error => !error.message.includes('local-test-token') && /401|Authentication failed|terminal prompts disabled/.test(error.message))
  assert.ok(requests > 0)
  authorized = true
  await assert.rejects(linkMintCheckout({ ...params, revision: '0'.repeat(40) }, deps), /moved from/)
  await assert.rejects(attempt({ checkLaunch() { throw new Error('missing guidance') } }), /missing guidance/)
  assert.deepEqual(await readdir(dir), ['.tlda-daemon.yaml'])
  assert.equal(sourceSync.getSourceDir(project), null)
  // Another writer wins the destination after staging, even with no files.
  let winner
  await assert.rejects(attempt({ async checkLaunch() {
    await mkdir(sourceDir)
    winner = await lstat(sourceDir)
  } }), /appeared during the clone/)
  assert.equal((await lstat(sourceDir)).ino, winner.ino)
  assert.deepEqual(await readdir(sourceDir), [])
  assert.deepEqual((await readdir(dir)).sort(), ['.tlda-daemon.yaml', project])
  assert.equal(sourceSync.getSourceDir(project), null)
  await rmdir(sourceDir)
  let replacement
  await assert.rejects(attempt({ async checkLaunch(staging) {
    // A replacement at the same pathname does not belong to this attempt.
    replacement = staging
    await rename(staging, join(root, 'displaced'))
    await mkdir(staging)
    await writeFile(join(staging, 'notes'), 'keep')
    throw new Error('staging changed')
  } }), /staging changed/)
  assert.equal(await readFile(join(replacement, 'notes'), 'utf8'), 'keep')
  await rm(replacement, { recursive: true })
  await mkdir(sourceDir)
  await writeFile(join(sourceDir, 'existing'), 'keep')
  await assert.rejects(attempt(), {
    message: 'There’s already a folder called article on target, and it isn’t this project. Nothing was changed.',
  })
  assert.equal(await readFile(join(sourceDir, 'existing'), 'utf8'), 'keep')
  await rm(sourceDir, { recursive: true })
  const [first, replay] = await Promise.all([attempt(), attempt()])
  assert.equal(first.reused, false)
  assert.equal(replay.reused, true)
  assert.ok(first.bindingId)
  assert.equal(first.bindingId, replay.bindingId)
  const confirmed = { project, checkoutBindingId: first.bindingId, getProjectSourceDir: sourceSync.getSourceDir }
  assert.equal(resolveMintCwd(confirmed), sourceDir)
  assert.throws(() => resolveMintCwd({ ...confirmed, cwd: dir }), /cannot be overridden/)
  assert.deepEqual(sourceSync.watchedProjects(), [{ project, sourceDir }])
  assert.equal(git(sourceDir, 'remote', 'get-url', 'tlda'), origin + '/git/article')
  assert.equal(git(sourceDir, 'rev-parse', 'HEAD'), params.revision)
  assert.equal(git(sourceDir, 'status', '--porcelain'), '')
  await writeFile(join(sourceDir, 'paper.tex'), 'local edit')
  await assert.rejects(attempt(), /local edits/)
  assert.equal(await readFile(join(sourceDir, 'paper.tex'), 'utf8'), 'local edit')
  git(sourceDir, 'switch', '-qc', 'private')
  await assert.rejects(attempt(), /private/)
  assert.equal(git(sourceDir, 'branch', '--show-current'), 'private')
  sourceSync.unbindSource(project, sourceDir)
  assert.throws(() => resolveMintCwd(confirmed), /Choose the project again/)
  const other = join(dir, 'other')
  await mkdir(other)
  sourceSync.bindSource(project, other)
  assert.throws(() => resolveMintCwd(confirmed), /Choose the project again/)
  assert.equal(resolveMintCwd({ project, getProjectSourceDir: sourceSync.getSourceDir }), other)
  assert.deepEqual(await readdir(other), [])
  sourceSync.unbindSource(project, other)
  await rmdir(other)
  await rm(sourceDir, { recursive: true })
  await assert.rejects(attempt({ async linkSource() {
    await writeFile(join(sourceDir, 'new-notes'), 'keep')
    throw new Error('registration failed')
  } }), /registration failed.*was kept/)
  assert.equal(await readFile(join(sourceDir, 'new-notes'), 'utf8'), 'keep')
  assert.equal(sourceSync.getSourceDir(project), null)
  await rm(sourceDir, { recursive: true })
  await assert.rejects(attempt({ async linkSource() {
    // Even a clean working tree can have local work the daemon cannot see.
    await writeFile(join(sourceDir, 'paper.tex'), 'concurrent edit')
    git(sourceDir, '-c', 'user.name=Example', '-c', 'user.email=test@example.org', 'stash', 'push', '-q')
    assert.equal(git(sourceDir, 'status', '--porcelain'), '')
    throw new Error('link failed')
  } }), /link failed.*was kept/)
  assert.equal(sourceSync.getSourceDir(project), null)
  assert.equal(git(sourceDir, 'show', 'stash:paper.tex'), 'concurrent edit')
  assert.equal((await attempt()).reused, true)
  assert.equal(git(sourceDir, 'show', 'stash:paper.tex'), 'concurrent edit')
  sourceSync.unbindSource(project, sourceDir)
  await rm(sourceDir, { recursive: true })
  await writeFile(join(repo, '.tlda-daemon.yaml'), 'default: other')
  params.revision = commit()
  await assert.rejects(attempt(), /downloaded file/)
  assert.deepEqual(await readdir(dir), ['.tlda-daemon.yaml'])
})
