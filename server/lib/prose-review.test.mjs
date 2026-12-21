import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceGitStore } from './source-git-store.mjs'
import { humanLines, reviewMatchesBuild, reviewSpans } from './prose-review.mjs'

test('Review keeps the published paper through source-only saves of other files', async t => {
  const gitDir = mkdtempSync(join(tmpdir(), 'prose-build-'))
  t.after(() => rmSync(gitDir, { recursive: true, force: true }))
  execFileSync('git', ['init', '--quiet', '--bare', gitDir])
  const git = createSourceGitStore({ gitDir })
  const file = 'section.tex'
  const save = (parent, notes) => git.acceptRevision({
    project: 'paper', parent, message: 'Save',
    files: [{ path: file, content: 'Original paragraph.' }, ...(notes ? [{ path: 'notes.md', content: notes }] : [])],
  })
  const built = await save(null)
  const notes = await save(built, 'Notes')
  const revision = await save(notes, 'More notes')
  const bytes = (await git.readRevisionFiles(revision, [file])).get(file)
  const lifecycles = [
    { acceptSeq: 7, sourceRevision: built, build: { state: 'built' } },
    { acceptSeq: 8, sourceRevision: notes, build: { state: 'not_required' } },
    { acceptSeq: 13, sourceRevision: revision, build: { state: 'not_required' } },
  ]
  const matches = overrides => reviewMatchesBuild({ git, lifecycles, stamp: 7, file, revision, bytes, ...overrides })
  assert.equal(await matches({}), true)
  assert.equal(await matches({ lifecycles: lifecycles.slice(0, 1), revision: built }), true)
  assert.equal(await matches({ bytes: Buffer.from('Revised paragraph.') }), false)
  assert.equal(await matches({ file: 'notes.md' }), false)
  assert.equal(await matches({ revision: notes }), false)
  for (const stamp of [null, 6, 8, 14]) assert.equal(await matches({ stamp }), false)
  for (const state of ['built', 'partial', 'pending', 'build_failed', 'superseded']) {
    assert.equal(await matches({ lifecycles: [
      lifecycles[0], { ...lifecycles[1], build: { state } }, lifecycles[2],
    ] }), false, state)
  }
})

test('contributing human edits survive later agent updates elsewhere in the file', async t => {
  const gitDir = mkdtempSync(join(tmpdir(), 'prose-lines-'))
  t.after(() => rmSync(gitDir, { recursive: true, force: true }))
  execFileSync('git', ['init', '--quiet', '--bare', gitDir])
  const git = createSourceGitStore({ gitDir })
  const file = 'section.tex'
  const add = (parent, content, message) => git.acceptRevision({
    project: 'paper', parent, files: [{ path: file, content }], message,
  })
  const first = await add(null, 'Unknown', 'Initial')
  const human = await add(first, 'Unknown\nHuman', 'Tlda-Actor: fleet:writer')
  const dictated = await add(human, 'Unknown\nHuman\nDictated', 'Tlda-Actor: writer')
  const revision = await add(dictated, 'Unknown\nHuman\nDictated\nAgent', 'Tlda-Actor: fleet:editor')
  const lines = await humanLines(gitDir, revision, file, {
    getAgentsByIds: ids => ids.map(id => ({ id, human: id === 'fleet:writer' })),
    resolveHumanByToken: id => id === 'writer' ? { human: true } : null,
  })
  assert.deepEqual([...lines], [2, 3])
})

test('the project revision records the writer when its build parent has the same text', async t => {
  const gitDir = mkdtempSync(join(tmpdir(), 'prose-build-parent-'))
  t.after(() => rmSync(gitDir, { recursive: true, force: true }))
  const run = (...args) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8' }).trim()
  run('init', '--quiet', '--bare')
  const git = createSourceGitStore({ gitDir })
  const file = 'section.tex'
  const first = await git.acceptRevision({ project: 'paper', files: [{ path: file, content: 'Unknown\n' }] })
  const build = await git.acceptRevision({
    project: 'paper', files: [{ path: file, content: 'Unknown\nHuman\n' }],
    message: 'tlda closure build tree\n\nTlda-Build-Tree-Scope: closure',
  })
  const saved = run('commit-tree', build + '^{tree}', '-p', first, '-p', build,
    '-m', 'tlda project revision', '-m', 'Tlda-Actor: fleet:writer\nTlda-Build-Tree: ' + build)
  const revision = await git.acceptRevision({
    project: 'paper', parent: saved, files: [{ path: file, content: 'Unknown\nHuman\nAgent\n' }],
    message: 'Tlda-Actor: fleet:editor',
  })
  const lines = await humanLines(gitDir, revision, file, {
    getAgentsByIds: ids => ids.map(id => ({ id, human: id === 'fleet:writer' })),
  })
  assert.deepEqual([...lines], [2])
})

test('a known human line mutes only its paragraph, with Unicode before duplicate phrases', () => {
  const paragraph = '📖 We get this\nfor free.'
  const text = paragraph + '\n\n' + paragraph
  const length = [...paragraph].length
  const findings = [0, length + 2].map(start => ({
    para_from: start, para_to: start + length, from: start + length - 9, to: start + length - 1,
    text: 'for free', component: 'expo:chatty', reason: 'Aside', span_kind: 'clause',
  }))
  const uncertain = reviewSpans(text, findings, new Set())
  assert.deepEqual(uncertain.map(s => text.slice(s.from, s.to)), ['for free', 'for free'])
  assert.deepEqual(reviewSpans(text, findings, new Set([1])), [uncertain[1]])
  assert.deepEqual(reviewSpans(text, findings, new Set([4])), [uncertain[0]])
  assert.throws(() => reviewSpans(text, [{ ...findings[0], from: 0 }], new Set()), /range/)
})
