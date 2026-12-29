import assert from 'node:assert/strict'
import test from 'node:test'
import { validateServerConfigTopLevel } from './daemon-config-schema.mjs'
import {
  guidanceSections, matchInboxGuidance, normalizeInboxGuidanceHints, withGuidance,
} from './inbox-guidance-hints.mjs'

const rule = { id: 'outline', section: 'outline', pattern: String.raw`\boutlin(?:e|es|ed|ing)\b` }
const config = { enabled: true, sourceFile: '/reference/guide.md', rules: [rule] }
const owner = 'fleet:owner'
const agent = 'fleet:reader'
const chat = { type: 'chat', from: owner, text: 'An outline, please.' }

test('the server accepts the key and ignores absent, disabled or malformed hints', () => {
  validateServerConfigTopLevel({ inboxGuidanceHints: config })
  for (const raw of [undefined, {}, { ...config, enabled: false }, { ...config, sourceFile: '' },
    { ...config, senderId: '' }, { ...config, rules: [null, {}, { ...rule, pattern: '[' }] }]) {
    assert.equal(normalizeInboxGuidanceHints(raw), null)
  }
  const { senderId, rules, cooldownMs, cacheTtlMs } = normalizeInboxGuidanceHints({ ...config, senderId: owner, rules: [rule, null] })
  assert.equal(senderId, owner)
  assert.equal(rules.length, 1)
  assert.equal(cooldownMs, 3_600_000)
  assert.equal(cacheTtlMs, 30_000)
})

test('explicit sections keep examples, indentation, fences and subheadings, stopping at peers or parents', () => {
  const body = 'Definition.\n\n- Claim\n  - Evidence\n\n### Example\n~~~\n# Code\n~~~\n\n**Tool:** send'
  const sections = guidanceSections(
    `# Guide\n## Outline\nUnmarked.\n## Topic {#outline}\n\n${body}\n\n## Next {#diff}\nChanges.\n# End\n`)
  assert.deepEqual([...sections], [['outline', body], ['diff', 'Changes.']])
  assert.equal(guidanceSections('## Outline\nNo id.').size, 0)
  assert.equal(guidanceSections('## Last {#last}\r\n\r\nEnd.').get('last'), 'End.')
})

test('only direct owner chat matches, once per configured rule per page', () => {
  const { rules } = normalizeInboxGuidanceHints(config)
  const match = (messages, reader = agent) => matchInboxGuidance(messages, reader, owner, rules)
  const other = 'fleet:other'
  const excluded = [
    { ...chat, from: other }, { ...chat, type: 'timer' }, { ...chat, text: 'outliner or diff' },
    { ...chat, metadata: { wiretap_cc: true } }, { ...chat, metadata: { wiretap_cc: [agent] } },
    { ...chat, recipients: [other], metadata: { wiretap_cc: [agent] } },
  ]
  assert.deepEqual(match(excluded), [])
  assert.deepEqual(match([chat], owner), [])
  for (const text of ['Outline?', 'OUTLINES', 'outlined', 'outlining']) {
    assert.deepEqual(match([...excluded, { ...chat, text }, chat]), [{ index: excluded.length, rule: rules[0] }])
  }
  const watched = { ...chat, recipients: [agent, other], metadata: { addressed_to: [agent], wiretap_cc: [other] } }
  assert.equal(match([watched]).length, 1)
  assert.deepEqual(match([watched], other), [])
})

test('the note is separate from the sender and preserves existing reminders and event fields', () => {
  const event = Object.freeze({ ...chat, metadata: Object.freeze({ chatReminder: 'First', priority: 'urgent' }) })
  const result = withGuidance(event, 'guide.md', 'outline', 'Example.')
  assert.equal(result.text, event.text)
  assert.equal(result.metadata.priority, 'urgent')
  assert.match(result.metadata.chatReminder, /^First\n\nSystem guidance from guide\.md #outline .*\n\nExample\.$/)
  assert.equal(event.metadata.chatReminder, 'First')
})
