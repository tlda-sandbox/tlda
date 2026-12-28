import '../lib/test-support/wire-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import express from 'express'
import routes from './projects.mjs'
import { closeProjectStore, initProjectStore, sourceLifecycleStore } from '../lib/project-store.mjs'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { outlineLinkTarget } from '../../shared/outline-link.mjs'

for (const role of ['AUTHOR', 'COMMITTER']) {
  process.env['GIT_' + role + '_NAME'] = 'Outline test'
  process.env['GIT_' + role + '_EMAIL'] = 'outline@example.invalid'
}

test('scratch outlines open the live checkout in the browser API, CLI and MCP without adopting it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'scratch-outline-'))
  const checkout = join(dir, 'checkout')
  await mkdir(join(checkout, 'scratch'), { recursive: true })
  await initProjectStore(join(dir, 'projects'))
  const app = express()
  app.use(express.json())
  app.use('/api/projects', routes)
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const url = 'http://127.0.0.1:' + server.address().port
  const manager = createGitSyncManager({ bindingsFile: join(dir, 'bindings.json'), daemonId: 'reader', server: url })
  const client = new Client({ name: 'outline-test', version: '1' })
  t.after(async () => {
    await client.close()
    await manager.closeAll()
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    await rm(dir, { recursive: true, force: true })
  })
  const requests = []
  const send = async (project, method, params) => {
    assert.equal(method, 'project-git-remote')
    requests.push(params.operation)
    return manager.remoteOperation(project, params.operation, params)
  }
  app.locals.sendProjectSourceDaemon = send
  const post = (endpoint, data) => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
  const projects = url + '/api/projects'
  const endpoint = projects + '/paper/tex-outline'
  const open = (file, options) => fetch(endpoint + '?' + new URLSearchParams({ file, ...options }))
  const documentRoots = [{ path: 'main.tex', format: 'svg' }]
  const created = await post(projects, { name: 'paper', documentRoots })
  assert.equal(created.status, 201, await created.text())
  manager.bindSource('paper', checkout, { documentRoots })
  const git = await (await sourceLifecycleStore('paper')).gitRepository()
  assert.equal(await git.head('paper'), null)
  await writeFile(join(dir, 'daemon.yaml'), 'environments:\n  default: outline\n  values:\n    outline:\n      database: ' + url + '\n      store: ' + url + '\n      licenseKey: ""\n')
  const env = { ...process.env, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'outline', FLEET_HARNESS: 'codex' }
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['mcp-server/index.mjs'], stderr: 'pipe', env }))
  const call = args => client.callTool({ name: 'tex_outline', arguments: args })

  // The first revision need not exist for a draft to be readable.
  for (const ext of ['md', 'qmd', 'tex']) {
    const file = 'scratch/draft.' + ext
    const source = (ext === 'tex' ? '\\section{Results}' : '# Results') + '\n\nFirst sentence. Second sentence.\n'
    await writeFile(join(checkout, file), source)
    const target = outlineLinkTarget('/?project=paper&outline=' + file + '&section=Results&depth=4', url)
    assert.deepEqual(target, { project: 'paper', file, section: 'Results', depth: 4 })
    const response = await open(target.file, { section: target.section, depth: target.depth, editor: '1' })
    const editor = await response.json()
    assert.equal(response.status, 200, JSON.stringify(editor))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(editor.readOnly, true)
    assert.equal(editor.meta.readOnly, true)
    assert.equal(editor.meta.lock, 'none')
    assert.equal(editor.meta.expectedRevision, null)
    assert.equal(editor.sections[0].title, 'Results')
    assert.match(editor.body, /^# Results .*\n- First sentence\. .*\n  - Second sentence\./)
    const result = await call({ action: 'open', ...target })
    const markdown = result.content[0].text
    assert.ok(!result.isError, markdown)
    assert.match(markdown, /^readOnly: true$/m)
    assert.ok(markdown.endsWith(editor.body), markdown)
    for (const action of ['preview', 'commit']) {
      const refused = await call({ action, markdown })
      assert.ok(refused.isError)
      assert.match(refused.content[0].text, /read-only/)
      const denied = await post(endpoint + '/' + action, { markdown, allowLockedEdit: true })
      const body = await denied.json()
      assert.equal(denied.status, 400)
      assert.equal(body.written, false)
      assert.match(body.error, /read-only/)
    }
  }
  assert.equal(await git.head('paper'), null)

  // A committed copy must not pin subsequent reads, even by short name.
  const file = 'scratch/draft.tex'
  const files = [{ path: 'main.tex', content: '\\section{Paper}\n' }, { path: file, content: '\\section{Old}\n' }]
  const revision = await git.acceptRevision({ project: 'paper', parent: null, files })
  await git.advanceHead('paper', revision, null)
  const first = await (await open(file, { revision })).json()
  assert.match(first.markdown, /# Results /)
  const paper = await (await open('main.tex', { editor: '1' })).json()
  assert.equal(paper.readOnly, false)
  assert.equal(paper.meta.expectedRevision, revision)
  await writeFile(join(checkout, file), '\\section{Revised}\n')
  const cli = await promisify(execFile)(process.execPath, ['cli/tlda.mjs', 'outline', 'open', 'paper', '--file', file], { env })
  assert.match(cli.stdout, /# Revised /)
  for (const path of [file, 'draft.tex']) {
    const editor = await (await open(path, { revision, editor: '1' })).json()
    assert.equal(editor.meta.file, file)
    assert.equal(editor.readOnly, true)
    assert.match(editor.body, /# Revised /)
  }
  const forged = first.markdown.replace('readOnly: true', 'readOnly: false').replace('expectedRevision: null', 'expectedRevision: ' + revision)
  const denied = await post(endpoint + '/commit', { markdown: forged })
  assert.match((await denied.json()).error, /read-only/)
  await unlink(join(checkout, file))
  assert.equal((await open(file)).status, 404)

  // Invalid requests and other untracked files never reach the checkout.
  const count = requests.length
  await writeFile(join(checkout, 'private.tex'), 'Private.')
  assert.equal((await open('private.tex')).status, 404)
  for (const path of ['/scratch/draft.md', 'scratch/../private.tex', 'scratch/..\\private.tex', 'scratch/a.txt']) {
    assert.equal((await open(path)).status, 400)
  }
  assert.equal(requests.length, count)
  await symlink(join(dir, 'daemon.yaml'), join(checkout, file))
  assert.match((await (await open(file)).json()).error, /outside the bound checkout/)

  // Only an unsupported operation on an older daemon triggers the fallback.
  assert.ok(requests.every(operation => operation === 'read-checkout-outline-source'))
  app.locals.sendProjectSourceDaemon = async (...args) => {
    if (args[2].operation === 'read-checkout-outline-source') throw new Error('unsupported Git remote operation: read-checkout-outline-source')
    return send(...args)
  }
  for (const ext of ['md', 'qmd']) {
    assert.match((await (await open('scratch/draft.' + ext)).json()).markdown, /# Results /)
    assert.equal(requests.at(-1), 'read-checkout-markdown')
  }
  assert.equal((await open(file)).status, 503)
  delete app.locals.sendProjectSourceDaemon
  assert.equal((await open(file)).status, 503)
  assert.equal(await git.head('paper'), revision)
  assert.equal((await git.readRevisionFiles(revision, [file])).get(file).toString(), files[1].content)
})
