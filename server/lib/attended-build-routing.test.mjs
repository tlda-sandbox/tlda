import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { createRemoteTransport } from './build-transport.mjs'
import { routeAttendedBuilds } from './build-dispatch.mjs'
import { createAttendedExecutorGitApp } from './attended-executor-git.mjs'

const executor = { url: 'ws://127.0.0.1:17711', git: { url: 'http://127.0.0.1:17713', listenPort: 17714 } }

test('a healthy attended executor builds unrelated projects and a replay goes directly to the default executor', async () => {
  const health = { rsync: { port: 17712 } }
  const selected = []
  let probes = 0
  const transport = routeAttendedBuilds({
    revision: 'served',
    fallback: { start: job => ['default', job.name] },
    remote: {
      async checkHealth() { probes++; return health },
      start(job, _handlers, admissionHealth) {
        assert.equal(admissionHealth, health)
        return ['attended', job.name]
      },
    },
  })
  const handlers = { onExecutorSelected: info => selected.push(info) }
  assert.deepEqual(await transport.start({ name: 'unrelated' }, handlers), ['attended', 'unrelated'])
  assert.deepEqual(await transport.start({ name: 'unrelated', retryOnDefaultExecutor: true }, handlers), ['default', 'unrelated'])
  assert.equal(probes, 1)
  assert.deepEqual(selected, [{ label: 'attended executor', revision: 'served' }])
})

test('an unavailable attended executor goes directly to the iMac without a remote start or replay', async () => {
  const calls = []
  const remote = createRemoteTransport({
    executorUrl: executor.url, expectedRevision: 'served',
    stagingRoot: '/unused', fallbackOnUnavailable: true,
    readProject() { assert.fail('must not prepare a remote job') },
    async fetchImpl(url, { signal }) {
      calls.push(url)
      assert.ok(signal)
      throw new Error('connection refused')
    },
  })
  const transport = routeAttendedBuilds({
    fallback: { start(job) { calls.push(job.name); return 'local job' } },
    remote,
    revision: 'served',
  })
  assert.equal(await transport.start({ name: 'unrelated' }, {
    onExecutorSelected() { assert.fail('must not select the remote executor') },
    onExit() { assert.fail('must not emit an executor-loss exit') },
  }), 'local job')
  assert.deepEqual(calls, ['http://127.0.0.1:17711/health', 'unrelated'])
})

test('attended executor config accepts loopback forwards independently of book configuration', () => {
  assert.deepEqual(validateServerConfigTopLevel({ attendedBuildExecutor: executor }).attendedBuildExecutor, executor)
  assert.throws(() => validateServerConfigTopLevel({
    attendedBuildExecutor: { ...executor, url: 'ws://executor.example:17711' },
  }), /127\.0\.0\.1/)
})

test('the attended Git listener serves unrelated projects and allows only authenticated upload-pack', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-attended-git-listener-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repository = join(root, 'repository.git')
  execFileSync('git', ['init', '--bare', '--quiet', repository])
  const git = (args, options) => execFileSync('git', ['-C', repository, ...args], options).toString().trim()
  const tree = git(['mktree'], { input: '' })
  const revision = git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'chapter'])
  git(['update-ref', 'refs/heads/main', revision])
  const lookups = []
  const app = createAttendedExecutorGitApp({
    token: 'trial-secret',
    repositoryForProject: project => {
      lookups.push(project)
      if (project !== 'unrelated') throw new Error('missing project')
      return { gitDir: repository }
    },
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const authorization = `Basic ${Buffer.from('attended-build-executor:trial-secret').toString('base64')}`
  const verify = async (path, status, options) => {
    const response = await fetch(origin + path, options)
    assert.equal(response.status, status, path)
    return response.text()
  }
  const headers = { authorization }
  const upload = '/info/refs?service=git-upload-pack'
  await verify('/git/unrelated' + upload, 401)
  await verify('/git/other' + upload, 404, { headers })
  await verify('/git/unrelated/info/refs?service=git-receive-pack', 403, { headers })
  await verify('/git/unrelated/git-receive-pack', 403, { headers, method: 'POST' })
  await verify('/api/health', 403, { headers })
  assert.match(await verify('/git/unrelated' + upload, 200, { headers }), /# service=git-upload-pack/)
  assert.deepEqual(lookups, ['other', 'unrelated'])
  const client = join(root, 'client')
  execFileSync('git', ['init', '--quiet', client])
  await promisify(execFile)('git', ['-C', client, '-c', `http.extraHeader=Authorization: ${authorization}`,
    'fetch', `${origin}/git/unrelated`, 'refs/heads/main'])
  assert.equal(execFileSync('git', ['-C', client, 'rev-parse', 'FETCH_HEAD']).toString().trim(), revision)
})
