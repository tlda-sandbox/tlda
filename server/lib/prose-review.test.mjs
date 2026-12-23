import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceGitStore } from './source-git-store.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'
import { formatGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'
import { formatRestoredProseTrailer } from '../../shared/restored-prose-trailer.mjs'
import { humanLines, restoredProseRanges, reviewMatchesBuild, reviewSpans, verifyRestoredProse } from './prose-review.mjs'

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

test('a guarded save does not credit the submitter for unchanged build-only prose', async t => {
  const gitDir = mkdtempSync(join(tmpdir(), 'prose-build-input-'))
  t.after(() => rmSync(gitDir, { recursive: true, force: true }))
  const run = (...args) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8' }).trim()
  run('init', '--quiet', '--bare')
  const git = createSourceGitStore({ gitDir })
  const fleet = { getAgentsByIds: ids => ids.map(id => ({ id, human: id === 'fleet:writer' })) }
  const file = 'section.tex'
  const imported = 'The input already contained this passage.'
  const oldSection = imported + '\n\nAnother imported paragraph.\n'
  const first = await git.acceptRevision({ project: 'paper', files: [{ path: 'main.tex', content: 'Original root.\n' }] })
  const build = await git.acceptRevision({
    project: 'paper', parent: first,
    message: 'Build input prepared by an agent',
    files: [{ path: 'main.tex', content: 'Original root.\n' }, { path: file, content: oldSection }],
  })
  const pin = run('commit-tree', first + '^{tree}', '-p', first, '-p', build,
    '-m', 'Accept root source', '-m', buildTreeMessageBody(build))
  const root = { path: 'main.tex', content: 'Original root.\n\\input{section}\n' }
  const newFile = { path: 'new.tex', content: 'A newly written file.\n' }
  const save = (parent, content) => git.acceptRevision({
    project: 'paper', parent,
    message: ['Save', '', 'Tlda-Actor: fleet:writer', formatGuardedSourcePinTrailer(parent)].join('\n'),
    files: [root, { path: file, content }, newFile],
  })
  const reIncluded = await save(pin, oldSection)
  const human = async (revision, path) => [...await humanLines(gitDir, revision, path, fleet)]
  assert.deepEqual(await human(reIncluded, file), [])
  assert.deepEqual(await human(reIncluded, root.path), [2])
  assert.deepEqual(await human(reIncluded, newFile.path), [1])

  const authored = 'The writer added this revised paragraph.'
  const edited = await save(reIncluded, imported + '\n\n' + authored + '\n')
  const lines = new Set(await human(edited, file))
  assert.deepEqual([...lines], [3])
  const finding = {
    para_from: 0, para_to: imported.length, from: 0, to: imported.length, text: imported, component: 'prose',
  }
  assert.deepEqual(reviewSpans(imported + '\n\n' + authored + '\n', [finding], lines).map(span => span.from), [0])

  const cite = (revision, from, passage) => verifyRestoredProse({
    citation: { project: 'paper', revision, file, from, to: from + passage.length },
    file: 'copy.tex', before: '', after: passage, fleet,
    openOrigin: async (project, origin) => project === 'paper' && [reIncluded, edited].includes(origin) ? git : null,
  })
  await assert.rejects(cite(reIncluded, 0, imported), /recorded human writer/)
  await assert.rejects(cite(edited, 0, imported), /recorded human writer/)
  assert.deepEqual((await cite(edited, imported.length + 2, authored)).destination,
    { file: 'copy.tex', from: 0, to: authored.length })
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

test('a verified exact restore follows its occurrence through later accepted saves', async t => {
  const gitDir = mkdtempSync(join(tmpdir(), 'prose-restore-'))
  t.after(() => rmSync(gitDir, { recursive: true, force: true }))
  execFileSync('git', ['init', '--quiet', '--bare', gitDir])
  const git = createSourceGitStore({ gitDir })
  const file = 'section.tex'
  const fleet = { getAgentsByIds: ids => ids.map(id => ({ id, human: id === 'fleet:writer' })) }
  const save = (project, parent, text, message, files = []) => git.acceptRevision({
    project, parent, message, files: [{ path: file, content: text }, ...files],
  })
  const passage = 'The precise original wording.'
  const original = '📖 ' + passage
  const human = await save('original', null, original, 'Tlda-Actor: fleet:writer')
  const agent = await save('original', human, '📖 Another wording.', 'Tlda-Actor: fleet:editor')
  const openOrigin = async (project, revision) => project === 'original' && [human, agent].includes(revision) ? git : null
  const before = 'An earlier paragraph.\n'
  const after = before + 'Agent lead. ' + passage + ' Agent ending.\n'
  const citation = { project: 'original', revision: human, file, from: 3, to: original.length }
  const verify = overrides => verifyRestoredProse({ citation, file, before, after, openOrigin, fleet, ...overrides })
  const restored = await verify()
  const base = await save('copy', null, before, 'Initial')
  const revision = await save('copy', base, after, [
    'Restored passage', '', 'Tlda-Actor: fleet:editor',
    formatGuardedSourcePinTrailer(base), formatRestoredProseTrailer(restored),
  ].join('\n'))
  const shifted = 'A later introduction.\n' + after
  const edited = await save('copy', revision, shifted, 'Tlda-Actor: fleet:another-editor')
  const unrelated = await save('copy', edited, shifted, 'Unrelated', [{ path: 'notes.md', content: 'Notes' }])
  const ranges = overrides => restoredProseRanges({ git, revision: unrelated, file, text: shifted, openOrigin, fleet, ...overrides })
  const start = shifted.indexOf(passage)
  assert.deepEqual(await ranges(), [{ from: start, to: start + passage.length }])
  assert.equal((await humanLines(gitDir, unrelated, file, fleet)).size, 0)
  assert.deepEqual(await ranges({ openOrigin: async () => null }), [])
  assert.deepEqual(await ranges({ revision: base, text: before }), [])
  const duplicate = shifted + passage + '\n'
  const repeated = await save('copy', unrelated, duplicate, 'Tlda-Actor: fleet:editor')
  assert.deepEqual(await ranges({ revision: repeated, text: duplicate }), [])
  const wrongRange = { ...restored, destination: { ...restored.destination, from: restored.destination.from - 1 } }
  const unverified = await save('copy', base, after, [
    'Unchecked citation', '', 'Tlda-Actor: fleet:editor',
    formatGuardedSourcePinTrailer(base), formatRestoredProseTrailer(wrongRange),
  ].join('\n'))
  assert.deepEqual(await ranges({ revision: unverified, text: after }), [])
  await assert.rejects(verify({ after: after + passage }), /unambiguous/)
  await assert.rejects(verify({ before: after }), /unambiguous/)
  await assert.rejects(verify({ after: after.replace('precise', 'changed') }), /unambiguous/)
  await assert.rejects(verify({
    citation: { ...citation, revision: agent, to: '📖 Another wording.'.length },
    after: 'Another wording.',
  }), /recorded human writer/)
  await assert.rejects(verify({ openOrigin: async () => null }), /unavailable/)
})

test('copied words suppress only the matched part of a detector mark', () => {
  const before = '📖 Agent lead. '
  const copied = 'The precise original wording.'
  const after = ' Agent ending.'
  const text = before + copied + after
  const protectedRange = { from: before.length, to: before.length + copied.length }
  const finding = (start, end) => ({
    para_from: 0, para_to: [...text].length,
    from: [...text.slice(0, start)].length, to: [...text.slice(0, end)].length,
    text: text.slice(start, end), component: 'proof',
  })
  const findings = [finding(protectedRange.from, protectedRange.to), finding(0, text.length)]
  assert.equal(reviewSpans(text, findings, new Set()).length, 2)
  const spans = reviewSpans(text, findings, new Set(), [protectedRange])
  assert.deepEqual(spans.map(({ from, to }) => text.slice(from, to)), [before, after])
})
