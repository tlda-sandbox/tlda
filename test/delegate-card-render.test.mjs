import assert from 'node:assert/strict'
import test from 'node:test'

import { delegationDirection, delegationPairs, renderChatLine } from '../src/fleet/chat-render.mjs'

const ctx = {
  agentLabel: id => String(id || '').replace('fleet:', ''),
  getNickClass: () => 'nick-agent-0',
  isHumanId: id => id === 'fleet:skip',
  getAgents: () => [],
  getTasks: () => [],
  tldaToken: null,
  renderMarkdown: html => html,
  sendTargets: [],
}

function delegate(overrides = {}) {
  return {
    _evType: 'delegate',
    timestamp: '2026-09-26T12:00:00.000Z',
    from: 'fleet:alice',
    recipients: ['fleet:skip'],
    _description: 'Review the q3 outline',
    _taskId: 'task-123',
    _criteria: ['outline reads end to end', 'no placeholder sections'],
    _message: 'Please review the attached outline.',
    _dbId: '99',
    ...overrides,
  }
}

// The delegate card once wrapped its title a letter per line on a phone. The
// header is the readable summary — description, routing, schedule — and the
// full message + criteria sit behind an expand toggle.
test('a delegate card header carries description, routing, and drag affordance', () => {
  const html = renderChatLine(delegate(), ctx)
  assert.match(html, /lifecycle-card lc-delegate/)
  assert.match(html, /data-task-id="task-123"/)
  assert.match(html, /data-lc-type="delegate"/)
  assert.match(html, /class="drag-handle"/)
  assert.match(html, /<span class="lc-title">Review the q3 outline<\/span>/)
  assert.match(html, /alice/)
  assert.match(html, /skip/)
})

test('the full message and criteria hide behind the expand toggle by default', () => {
  const html = renderChatLine(delegate(), ctx)
  assert.match(html, /<button type="button" class="lc-expand-btn"[^>]*>show full task<\/button>/)
  const more = html.slice(html.indexOf('class="lc-more"'))
  assert.match(html, /<div class="lc-more" style="display:none">/)
  assert.match(more, /Please review the attached outline\./)
  assert.match(more, /outline reads end to end/)
  assert.match(more, /no placeholder sections/)
})

test('a delegate card with no message, no criteria and no task to read has no toggle and no body', () => {
  const html = renderChatLine(delegate({ _taskId: '', _message: '', _criteria: [] }), ctx)
  assert.doesNotMatch(html, /lc-expand-btn/)
  assert.doesNotMatch(html, /lc-more/)
  assert.match(html, /Review the q3 outline/)
})

test('criteria alone still get a toggle and a body', () => {
  const html = renderChatLine(delegate({ _message: '' }), ctx)
  assert.match(html, /lc-expand-btn/)
  assert.match(html, /<div class="lc-more" style="display:none">/)
})

test('the schedule stays visible outside the collapsed body', () => {
  const html = renderChatLine(delegate({
    _taskNextFireAt: '2026-09-27T12:00:00.000Z',
    _taskRepeatSeconds: 3600,
  }), ctx)
  const scheduleAt = html.indexOf('lc-task-schedule')
  const moreAt = html.indexOf('class="lc-more"')
  assert.ok(scheduleAt !== -1 && moreAt !== -1 && scheduleAt < moreAt)
  assert.match(html, /every 1h/)
})

// Counterfactuals: the sibling task cards keep their header-only shape.
test('a task_done card has no toggle and no collapsible body', () => {
  const html = renderChatLine({
    _evType: 'task_done',
    timestamp: '2026-09-26T12:00:00.000Z',
    from: 'fleet:alice',
    recipients: ['fleet:skip'],
    _agent: 'fleet:alice',
    _description: 'Review the q3 outline',
    _taskId: 'task-123',
  }, ctx)
  assert.match(html, /lifecycle-card lc-done/)
  assert.match(html, /Review the q3 outline/)
  assert.doesNotMatch(html, /lc-expand-btn/)
  assert.doesNotMatch(html, /lc-more/)
})

test('a bounced task card has no toggle and no collapsible body', () => {
  const html = renderChatLine({
    timestamp: '2026-09-26T12:00:00.000Z',
    from: 'fleet:alice',
    recipients: ['fleet:skip'],
    text: '**Task bounced back:** needs a clearer scope',
  }, ctx)
  assert.match(html, /lifecycle-card lc-bounced/)
  assert.match(html, /needs a clearer scope/)
  assert.doesNotMatch(html, /lc-expand-btn/)
  assert.doesNotMatch(html, /lc-more/)
})

// The edge collapse control (borrowed thread UI) mounts into the shell; the
// shell exists exactly when the card has a body to collapse.
test('a delegate card with a body carries the edge-collapse mount shell', () => {
  const html = renderChatLine(delegate(), ctx)
  assert.match(html, /<div class="semantic-operation-expanded-shell lc-collapse-shell"><\/div>/)
  assert.match(html, /lifecycle-card lc-delegate lc-collapsible/)
})

test('a delegate card with no body has no mount shell and no collapsible class', () => {
  const html = renderChatLine(delegate({ _taskId: '', _message: '', _criteria: [] }), ctx)
  assert.doesNotMatch(html, /lc-collapse-shell/)
  assert.doesNotMatch(html, /lc-collapsible/)
})

// A brief can grow after the delegation was sent. The browser's task list has no
// text for an agent's task, so the card has to know to read the brief by id.
test('a card whose task has no text here shows the sent text and names the task to read', () => {
  const listed = { ...ctx, getTasks: () => [{ id: 'task-123', agent: 'fleet:bob', status: 'pending', description: 'Review' }] }
  for (const known of [ctx, listed]) {
    const html = renderChatLine(delegate(), known)
    const slot = html.match(/<div class="semantic-operation-body task-brief-body" data-semantic-operation="([^"]*)">([^<]*)<\/div>/)
    assert.ok(slot, 'the card has a place for the stored brief')
    assert.deepEqual(JSON.parse(slot[1].replace(/&quot;/g, '"')), { kind: 'task', task_id: 'task-123', sentLength: delegate()._message.length })
    assert.equal(slot[2], 'Please review the attached outline.')
  }
})

test('a card whose task has its text here shows the longer of the two and reads nothing', () => {
  const full = 'Please review the attached outline. Appended: and the appendix.'
  const html = renderChatLine(delegate(), { ...ctx, getTasks: () => [{ id: 'task-123', status: 'pending', message: full }] })
  assert.ok(html.includes(full))
  assert.doesNotMatch(html, /task-brief-body/)
})

test('the header arrow follows who gave whom an unfinished task', () => {
  const pairs = delegationPairs([
    { delegated_by: 'fleet:alice', agent: 'fleet:bob', status: 'pending' },
    { delegated_by: 'fleet:alice', agent: 'fleet:carol', status: 'done' },
  ])
  const direction = (from, ...recipients) => delegationDirection({ from, recipients }, pairs)
  assert.equal(direction('fleet:alice', 'fleet:skip', 'fleet:bob'), 'down')
  assert.equal(direction('fleet:bob', 'fleet:alice'), 'up')
  assert.equal(direction('fleet:alice', 'fleet:carol'), 'none')
  assert.equal(delegationDirection({ from: 'fleet:alice', recipients: ['fleet:bob'], addressed_to: ['fleet:skip'] }, pairs), 'none')
})
