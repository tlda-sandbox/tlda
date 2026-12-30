// Row 5: Deduped "files left out" notices across daemon restarts, excluding
// local guidance files (AGENTS.md, CLAUDE.md, .agents/, .claude/, etc.).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDroppedDocumentsNoticeGate } from './dropped-documents-notice.mjs'

test('local guidance files emit zero notices even on first boot', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-row5-guidance-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const statePath = join(dir, 'dropped-documents-notified.testing.json')

  const gate = createDroppedDocumentsNoticeGate({ statePath })
  const res = gate.evaluate('adaptive-experiments', [
    'AGENTS.md',
    'CLAUDE.md',
    '.agents/skills/writer/SKILL.md',
    '.claude/rules/style.md',
  ])
  assert.equal(res.emit, false)
  assert.deepEqual(res.files, [])
})

test('simulated daemon restart with unchanged excluded files emits zero notices; set change emits once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-row5-restart-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const statePath = join(dir, 'dropped-documents-notified.testing.json')

  // Daemon boot 1: notices real excluded file (filtering out AGENTS.md).
  const boot1 = createDroppedDocumentsNoticeGate({ statePath })
  const first = boot1.evaluate('snmm', ['AGENTS.md', 'checks/bellman/README.md'])
  assert.equal(first.emit, true)
  assert.deepEqual(first.files, ['checks/bellman/README.md'])
  assert.doesNotMatch(first.message, /AGENTS\.md/)
  assert.match(first.message, /checks\/bellman\/README\.md/)

  // Same daemon boot: unchanged set emits zero notices.
  const repeat = boot1.evaluate('snmm', ['checks/bellman/README.md', 'AGENTS.md', 'CLAUDE.md'])
  assert.equal(repeat.emit, false)
  assert.equal(repeat.reason, 'unchanged')

  // Simulated daemon restart (fresh instance reading persisted statePath):
  // unchanged excluded files emit ZERO notices.
  const boot2 = createDroppedDocumentsNoticeGate({ statePath })
  const afterRestart = boot2.evaluate('snmm', ['AGENTS.md', 'checks/bellman/README.md'])
  assert.equal(afterRestart.emit, false)
  assert.equal(afterRestart.reason, 'unchanged')

  // Excluded file set changes (new excluded doc added): emits once and persists new signature.
  const changed = boot2.evaluate('snmm', ['AGENTS.md', 'checks/bellman/README.md', 'drafts/extra.md'])
  assert.equal(changed.emit, true)
  assert.equal(changed.reason, 'changed')
  assert.deepEqual(changed.files, ['checks/bellman/README.md', 'drafts/extra.md'])

  // Simulated second daemon restart with the updated set: zero notices again.
  const boot3 = createDroppedDocumentsNoticeGate({ statePath })
  assert.equal(boot3.evaluate('snmm', ['drafts/extra.md', 'checks/bellman/README.md']).emit, false)

  // Clearing back to empty (or only guidance files) clears persisted entry so a
  // later re-introduction notifies again.
  assert.equal(boot3.evaluate('snmm', ['AGENTS.md']).emit, false)
  const boot4 = createDroppedDocumentsNoticeGate({ statePath })
  const reintroduced = boot4.evaluate('snmm', ['checks/bellman/README.md'])
  assert.equal(reintroduced.emit, true)
  assert.equal(reintroduced.reason, 'initial')
})
