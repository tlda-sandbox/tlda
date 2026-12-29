import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { readWholeSource } from '../../mcp-server/lib/whole-source.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from '../lib/project-store.mjs'
import projectRoutes from './projects.mjs'

test('manifest GET follows the pinned Quarto inputs while ref keeps the source revision', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-source-'))
  await initProjectStore(dir)
  const app = express()
  app.use('/api/projects', projectRoutes)
  const server = app.listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(dir, { recursive: true, force: true })
  })
  await new Promise(resolve => server.once('listening', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const get = (file, revision) => fetch(`${origin}/api/projects/book/source/${file}${revision ? '?revision=' + revision : ''}`)
  const expectFile = async (file, revision, content, sourceRevision) => {
    const response = await get(file, revision)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('X-TLDA-Source-Revision'), sourceRevision)
    assert.equal(await response.text(), content)
  }
  createProject({ name: 'book', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const git = await (await sourceLifecycleStore('book')).gitRepository()
  const configs = ['_quarto.yml', '_quarto.yaml', '_quarto_book.yml', '_quarto_book.yaml', '_book.yml', '_book.yaml', '_quarto-slides.yml']
  const files = label => [...configs, 'index.qmd', 'notes.yml'].map(path => ({ path, content: `# ${path}\nbook:\n  title: ${label}\n` }))
  const original = files('Original')
  const rendered = files('Rendered')
  const base = await git.acceptRevision({ project: 'book', files: original })
  await git.advanceHead('book', base, null)
  await expectFile('_quarto.yml', null, original[0].content, base)
  const inputs = await git.acceptRevision({ project: 'book', parent: base, files: rendered })
  const proposal = await git.acceptRevision({ project: 'book', parent: inputs,
    files: [...original, { path: '_quarto-slides.yaml', content: 'obsolete' }], message: buildTreeMessageBody(inputs) })
  await git.advanceHead('book', proposal, base)
  for (const { path, content } of rendered.filter(entry => configs.includes(entry.path))) {
    await expectFile(path, null, content, proposal)
  }
  for (const { path, content } of original.filter(entry => !configs.includes(entry.path))) {
    await expectFile(path, null, content, proposal)
    await expectFile(path, proposal, content, proposal)
  }
  // A missing input must not resurrect an obsolete profile from the proposal.
  assert.equal((await get('_quarto-slides.yaml')).status, 404)
  assert.equal((await get('_quarto-slides.yaml', proposal)).status, 404)
  const missing = await git.acceptRevision({ project: 'book', parent: proposal, files: original, message: buildTreeMessageBody('0'.repeat(40)) })
  const malformed = await git.acceptRevision({ project: 'book', parent: missing, files: original, message: 'Tlda-Build-Tree: invalid' })
  await git.advanceHead('book', malformed, proposal)
  await expectFile('index.qmd', null, original.find(entry => entry.path === 'index.qmd').content, malformed)
  for (const [revision, reason] of [[missing, /named build tree .* is unavailable/], [malformed, /malformed Tlda-Build-Tree/], [null, /malformed Tlda-Build-Tree/]]) {
    const response = await get('_quarto.yml', revision)
    assert.equal(response.status, 400)
    assert.match((await response.json()).error, reason)
  }
  // The older pin must keep working even when the current head is malformed.
  await expectFile('_quarto.yml', base, original[0].content, base)
  await expectFile('_quarto.yml', proposal, rendered[0].content, proposal)
  const ref = await readWholeSource({ project: 'book', file: '_quarto.yml', whole: 'file', sourceRevision: proposal },
    '_quarto.yml', async (path, options) => {
      const response = await fetch(origin + path)
      return options?.raw ? response : response.json()
    })
  assert.equal(ref.structuredContent.content, rendered[0].content)
  assert.equal(ref.structuredContent.sourceRevision, proposal)

  // An unmirrored checkout commit still goes to the owning daemon.
  const checkoutOnly = 'f'.repeat(40)
  app.locals.sendProjectSourceDaemon = async (name, operation, params) => {
    assert.equal(operation, 'project-git-remote')
    assert.deepEqual(params, { operation: 'read-file', revision: checkoutOnly, file: '_quarto.yml' })
    return { revision: checkoutOnly, content: 'book: {}\n' }
  }
  await expectFile('_quarto.yml', checkoutOnly, 'book: {}\n', checkoutOnly)
})
