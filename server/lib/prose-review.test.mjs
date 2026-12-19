import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceGitStore } from './source-git-store.mjs'
import { humanLines, reviewSpans } from './prose-review.mjs'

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
