import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderRelevance } from './build-worker.mjs'
import { closeProjectStore, initProjectStore } from '../server/lib/project-store.mjs'
import { documentRootsMessageBody } from '../shared/build-tree-trailers.mjs'

async function setup(t, documentRoots, files) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-render-relevance-'))
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  const project = join(root, 'paper')
  mkdirSync(join(project, 'output'), { recursive: true })
  writeFileSync(join(project, 'project.json'), JSON.stringify({ name: 'paper', pages: 10, documentRoots }))
  writeFileSync(join(project, 'output/relevant-files.json'), JSON.stringify({ files }))
  await initProjectStore(root)
}

test('TeX render relevance carries unbuilt changes while preserving the own-change set', async t => {
  await setup(t, ['paper.tex', 'response.tex'], ['paper.tex', 'section.tex'])
  const own = ['notes.md']
  const carried = ['section.tex', ...own]
  const lifecycle = {
    listRevisionLifecycles: () => [],
    gitRepository: async () => ({
      diffRevisions: async base => ({ changed: base === 'built' ? carried : own, deleted: [] }),
    }),
  }
  const message = { name: 'paper', sourceRevision: 'current', acceptSeq: 3,
    scopeHeads: { publishedHead: 'unbuilt', scopeHead: 'built' } }
  const result = await renderRelevance(message, lifecycle)
  assert.equal(result.skip, false)
  assert.deepEqual(result.changedFiles, own)
  assert.deepEqual(result.scopeChangedFiles, carried)

  // A genuinely unrelated edit still publishes source without rendering.
  const outside = await renderRelevance({ ...message, scopeHeads: { publishedHead: 'built', scopeHead: 'built' } }, {
    ...lifecycle,
    gitRepository: async () => ({ diffRevisions: async () => ({ changed: own, deleted: [] }) }),
  })
  assert.equal(outside.skip, true)
  assert.equal(outside.reason, 'outside-tree')

  // A new root is relevant even though the old compiler never read it.
  const added = await renderRelevance(message, {
    ...lifecycle,
    gitRepository: async () => ({ diffRevisions: async () => ({ changed: ['response.tex'], deleted: [] }) }),
  })
  assert.equal(added.skip, false)
})

function rootChange({ previous, current, changed = ['notes.md'], kind = 'build' }) {
  const scopeHeads = { publishedHead: 'built', scopeHead: 'built', successfulBuildHead: 'built' }
  return renderRelevance({ name: 'paper', sourceRevision: 'current', scopeHeads, kind }, {
    listRevisionLifecycles: () => [],
    gitRepository: async () => ({
      diffRevisions: async () => ({ changed, deleted: [] }),
      readManifest: async () => current.map(path => ({ path })),
      readCommitMeta: async rev => ({ message: documentRootsMessageBody(rev === 'built' ? previous : current) }),
    }),
  })
}

test('only adding standalone Markdown roots leaves the compiled paper in place', async t => {
  const previous = ['paper.tex', 'response.tex']
  const current = [...previous, 'notes.md', 'more.markdown']
  await setup(t, current, ['paper.tex', 'response.tex', 'input.md'])
  const added = await rootChange({ previous, current })
  assert.equal(added.skip, true)
  assert.equal(added.reason, 'outside-tree')

  for (const prior of [null, ['paper.tex'], [...previous, 'old.tex'], [...previous, 'old.md']]) {
    const result = await rootChange({ previous: prior, current })
    assert.equal(result.skip, false)
    assert.match(result.reason, /declared document roots/)
  }
  const relevant = await rootChange({ previous, current, changed: ['notes.md', 'input.md'] })
  assert.equal(relevant.skip, false, 'TeX read the changed Markdown input')
  assert.equal((await rootChange({ previous, current, kind: 'rebuild' })).skip, false)
})

test('adding a Markdown root to a Markdown project still renders', async t => {
  const current = ['index.md', 'notes.md']
  await setup(t, current, ['index.md'])
  assert.equal((await rootChange({ previous: ['index.md'], current })).skip, false)
})
