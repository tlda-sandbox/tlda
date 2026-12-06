import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { routePrimaryBookBuilds } from './build-dispatch.mjs'
import { createPrimaryBookExecutorGitApp } from './primary-book-executor-git.mjs'

const book = { url: 'ws://127.0.0.1:17711', git: { url: 'http://127.0.0.1:17713', listenPort: 17714 } }

test('routing uses the book executor for the active item beside an unrelated build', async () => {
  const transport = routePrimaryBookBuilds({
    book, primaryBook: 'book',
    fallback: { start: job => ['default', job.name] },
    remote: { start: job => ['book', job.name] },
    isBookProject: async (name, primary) => {
      assert.equal(primary, 'book')
      if (name === 'uncertain') throw new Error('membership unreadable')
      return ['book', 'active-item'].includes(name)
    },
  })
  const start = (name, retryOnDefaultExecutor = false) => transport.start({ name, retryOnDefaultExecutor }, {})
  assert.deepEqual(await Promise.all([start('active-item'), start('unrelated')]),
    [['book', 'active-item'], ['default', 'unrelated']])
  assert.deepEqual(await start('book'), ['book', 'book'])
  assert.deepEqual(await start('active-item', true), ['default', 'active-item'])
  assert.deepEqual(await start('uncertain'), ['default', 'uncertain'])
})

test('the configured book executor requires a primary book and loopback forwards', () => {
  assert.deepEqual(validateServerConfigTopLevel({ primaryBook: 'book', primaryBookBuildExecutor: book }).primaryBookBuildExecutor, book)
  assert.throws(() => validateServerConfigTopLevel({ primaryBookBuildExecutor: book }), /requires primaryBook/)
  assert.throws(() => validateServerConfigTopLevel({
    primaryBook: 'book', primaryBookBuildExecutor: { ...book, url: 'ws://executor.example:17711' },
  }), /127\.0\.0\.1/)
})

test('the book Git listener accepts only authenticated upload-pack for the selected book', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-book-git-listener-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repository = join(root, 'repository.git')
  execFileSync('git', ['init', '--bare', '--quiet', repository])
  const git = (args, options) => execFileSync('git', ['-C', repository, ...args], options).toString().trim()
  const tree = git(['mktree'], { input: '' })
  const revision = git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'chapter'])
  git(['update-ref', 'refs/heads/main', revision])
  const lookups = []
  const app = createPrimaryBookExecutorGitApp({
    token: 'book-secret',
    isBookProject: async project => project === 'chapter',
    repositoryForProject: project => { lookups.push(project); return { gitDir: repository } },
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const authorization = `Basic ${Buffer.from('primary-book-executor:book-secret').toString('base64')}`
  const verify = async (path, status, options) => {
    const response = await fetch(origin + path, options)
    assert.equal(response.status, status, path)
    return response.text()
  }
  const headers = { authorization }
  const upload = '/info/refs?service=git-upload-pack'
  await verify('/git/chapter' + upload, 401)
  await verify('/git/other' + upload, 404, { headers })
  await verify('/git/chapter/info/refs?service=git-receive-pack', 403, { headers })
  await verify('/git/chapter/git-receive-pack', 403, { headers, method: 'POST' })
  await verify('/api/health', 403, { headers })
  assert.match(await verify('/git/chapter' + upload, 200, { headers }), /# service=git-upload-pack/)
  assert.deepEqual(lookups, ['chapter'])
  const client = join(root, 'client')
  execFileSync('git', ['init', '--quiet', client])
  await promisify(execFile)('git', ['-C', client, '-c', `http.extraHeader=Authorization: ${authorization}`,
    'fetch', `${origin}/git/chapter`, 'refs/heads/main'])
  assert.equal(execFileSync('git', ['-C', client, 'rev-parse', 'FETCH_HEAD']).toString().trim(), revision)
})
