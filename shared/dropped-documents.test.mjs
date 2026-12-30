import test from 'node:test'
import assert from 'node:assert/strict'
import { describeDropped, filterNoticeableDropped, isLocalGuidancePath, partitionDropped } from './dropped-documents.mjs'

test('book-owned files are split from unreached ones', () => {
  const { bookOwned, unreached } = partitionDropped(['decks/other.qmd', 'shared/new.qmd', 'bin/x.mjs', '_quarto.yml', '_extensions/a/b.qmd'])
  assert.deepEqual(unreached, ['decks/other.qmd'])
  assert.deepEqual(bookOwned, ['_extensions/a/b.qmd', '_quarto.yml', 'bin/x.mjs', 'shared/new.qmd'])
})

test('a book-owned drop does not claim that no root reaches it', () => {
  const message = describeDropped(['shared/new.qmd'])
  assert.doesNotMatch(message, /no document root reaches/)
  assert.match(message, /book-owned path .* absent from, or differing from, the item's base commit: shared\/new\.qmd\. Land it in the book base, then relink\./)
})

test('an unreached drop keeps its message', () => {
  assert.match(describeDropped(['outline.md']), /no document root reaches it: outline\.md\./)
})

test('local guidance files are excluded from dropped-document notices', () => {
  const guidance = [
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
    'subdir/AGENTS.md',
    'subdir/CLAUDE.local.md',
    '.agents/skills/writer/SKILL.md',
    '.claude/rules/paper.md',
    '.codex/instructions.md',
  ]
  for (const file of guidance) {
    assert.equal(isLocalGuidancePath(file), true, `${file} must be classified as local guidance`)
  }
  assert.equal(isLocalGuidancePath('outline.md'), false)
  assert.equal(isLocalGuidancePath('chapters/agents-overview.md'), false)
  assert.deepEqual(filterNoticeableDropped([...guidance, 'outline.md']), ['outline.md'])
  assert.equal(describeDropped(guidance), '')
  assert.match(describeDropped([...guidance, 'outline.md']), /1 tracked file.*outline\.md/)
})

test('a course checkout reports counts and a short sample instead of every dropped path', () => {
  const unreached = Array.from({ length: 1000 }, (_, i) => `decks/lesson-${String(i).padStart(4, '0')}.qmd`)
  const bookOwned = Array.from({ length: 100 }, (_, i) => `shared/chapter-${String(i).padStart(3, '0')}.qmd`)
  const message = describeDropped([...unreached, ...bookOwned])
  assert.match(message, /1000 tracked files/)
  assert.match(message, /100 files.*book-owned/)
  for (const file of [unreached[0], unreached[4], bookOwned[0], bookOwned[4]]) assert.ok(message.includes(file))
  for (const file of [unreached[5], unreached[999], bookOwned[5], bookOwned[99]]) assert.ok(!message.includes(file))
  assert.match(message, /995 more/)
  assert.match(message, /95 more/)
  assert.ok(message.length < 1200, `bounded chat message: ${message.length} characters`)
})
