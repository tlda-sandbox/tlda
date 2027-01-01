/**
 * A linked folder somebody moved or removed is not made again.
 *
 * Restarting the daemon after four linked folders had been trashed left four
 * empty Git repositories in their places, each then reported as a checkout on
 * the wrong branch.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { projectSyncHealth } from '../server/lib/source-sync-state.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, ...args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 }).then(({ stdout }) => stdout.trim())

async function linkedProjects(t, ...names) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-missing-folder-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  await git(root, 'init', '--bare', remote)
  const folders = {}
  for (const name of names) {
    const folder = folders[name] = join(root, `${name}'s folder`)
    await git(root, 'init', '-b', `tlda/${name}`, folder)
    await git(folder, 'config', 'user.name', 'fixture'); await git(folder, 'config', 'user.email', 'fixture@example.test')
    writeFileSync(join(folder, 'main.md'), `# ${name}\n`)
    await git(folder, 'add', '.'); await git(folder, 'commit', '-qm', 'base')
    await git(folder, 'push', '-q', remote, `HEAD:refs/tlda/source/${name}`)
  }
  const warned = [], told = [], watched = []
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'daemon-a', server: 'http://unused.test', remoteUrlFor: () => remote,
    watch: folder => { watched.push(folder); return { on() {}, async close() {} } },
    onSourceStartupWarning: ({ project }) => { told.push(project) },
    log: { info() {}, warn: line => warned.push(String(line)), error: line => warned.push(String(line)) },
  })
  t.after(() => manager.closeAll())
  for (const name of names) manager.bindSource(name, folders[name], { documentRoots: ['main.md'] })
  return { root, folders, manager, warned, told, watched, projects: names.map(name => ({ name })) }
}

test('a missing linked folder is logged and left missing, and the others sync', async t => {
  const { root, folders, manager, warned, told, watched, projects } = await linkedProjects(t, 'gone', 'here')
  const away = join(root, 'elsewhere')
  renameSync(folders.gone, away)

  await manager.sync(projects)
  assert.equal(existsSync(folders.gone), false)
  assert.ok(watched.includes(folders.here), 'the other project is watched')
  assert.deepEqual(told, [], 'the log is where it is said')
  const line = warned.find(line => line.startsWith('gone:'))
  assert.ok(line.includes(`folder ${folders.gone} is missing`), line)
  assert.ok(line.endsWith(`tlda project unlink gone '${folders.gone.replace("'", "'\\''")}'`), line)

  // The daemon's welcome announces every head in turn: one missing folder must not stop it.
  assert.deepEqual(await manager.headChanged('gone', null), { skipped: true, reason: 'source-dir-missing', sourceDir: folders.gone })
  await assert.rejects(manager.submit('gone'), error => error.message.includes(`folder ${folders.gone} is missing`), 'what somebody asks for says why not')
  assert.equal(existsSync(folders.gone), false)

  renameSync(away, folders.gone)
  await manager.sync(projects)
  assert.ok(watched.includes(folders.gone), 'it syncs again once the folder is back')

  renameSync(folders.here, away)
  await assert.rejects(manager.submit('here'), error => error.message.includes(`folder ${folders.here} is missing`), 'one that goes while it is being watched')
  assert.equal(existsSync(folders.here), false)
})

test("a source room's folder is still made for it", async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-folder-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await git(root, 'init', '--bare', join(root, 'server.git'))
  const working = join(root, 'paper', '.source-room', 'working')
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'paper', '.source-room', 'git-bindings.json'), daemonId: 'source-room:paper', server: 'http://unused.test',
    remoteUrlFor: () => join(root, 'server.git'), preserveAcceptedBuildTree: true, automaticEdits: false, log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => manager.closeAll())
  manager.bindSource('paper', working, { documentRoots: [] })
  await manager.sync([{ name: 'paper' }], { prepareOnly: true })
  assert.equal(existsSync(join(working, '.git')), true)
})

test('an existing link inside a checkout refuses before writing and only reports through project sync health', async t => {
  const { root, folders, manager, told, watched } = await linkedProjects(t, 'outer')
  const outer = realpathSync(folders.outer)
  const nested = join(outer, 'nested')
  mkdirSync(nested)
  const bindings = join(root, 'bindings.json')
  // Existing installations may already have linked a folder like this.
  writeFileSync(bindings, JSON.stringify({ inner: { bindingId: 'legacy-inner', sourceDir: nested, documentRoots: ['main.md'] } }))
  await git(outer, 'remote', 'add', 'tlda', join(root, 'outer.git'))
  const hook = join(outer, '.git', 'hooks', 'post-commit')
  const hookContent = '#!/bin/sh\nexit 0\n'
  writeFileSync(hook, hookContent, { mode: 0o755 })
  const refs = await git(outer, 'show-ref')
  const head = await git(outer, 'symbolic-ref', 'HEAD')
  const config = readFileSync(join(outer, '.git', 'config'), 'utf8')

  await manager.sync([{ name: 'inner' }], { prepareOnly: true })
  assert.deepEqual(watched, [])
  assert.throws(() => manager.assertCanBindSource('new', nested), { code: 'ERR_SOURCE_DIR_INSIDE_REPO' })
  await assert.rejects(manager.standOnWorkBranch('inner'), { code: 'ERR_SOURCE_DIR_INSIDE_REPO' })
  await assert.rejects(manager.submit('inner'), { code: 'ERR_SOURCE_DIR_INSIDE_REPO' })
  assert.equal((await manager.headChanged('inner')).reason, 'source-dir-inside-repo')
  const state = (await manager.syncStates()).inner
  const health = await projectSyncHealth('inner', { bindings: [{ daemonKey: 'test' }], connected: () => true, askDaemon: () => state })
  assert.equal(health.ok, false)
  assert.equal(health.sync, 'source-dir-inside-repo')
  assert.ok(health.error.includes(nested) && health.error.includes(outer), health.error)
  assert.deepEqual(told, [])
  assert.equal(await git(outer, 'show-ref'), refs)
  assert.equal(await git(outer, 'symbolic-ref', 'HEAD'), head)
  assert.equal(readFileSync(hook, 'utf8'), hookContent)
  assert.equal(readFileSync(join(outer, '.git', 'config'), 'utf8'), config)
  assert.equal(existsSync(join(nested, '.git')), false)
})

test('a fresh source room inside a checkout initializes only its own Git root', async t => {
  const { root, folders } = await linkedProjects(t, 'outer')
  const outer = realpathSync(folders.outer)
  const working = join(outer, 'data', 'paper', '.source-room', 'working')
  const config = readFileSync(join(outer, '.git', 'config'), 'utf8')
  const room = createGitSyncManager({
    bindingsFile: join(root, 'room-bindings.json'), daemonId: 'source-room:paper', server: 'http://unused.test',
    remoteUrlFor: () => join(root, 'server.git'), preserveAcceptedBuildTree: true, automaticEdits: false,
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => room.closeAll())
  room.bindSource('paper', working)
  await room.sync([{ name: 'paper' }], { prepareOnly: true })
  assert.equal(await git(working, 'rev-parse', '--show-toplevel'), working)
  assert.equal(await git(working, 'remote', 'get-url', 'tlda'), join(root, 'server.git'))
  assert.equal(readFileSync(join(outer, '.git', 'config'), 'utf8'), config)
})
