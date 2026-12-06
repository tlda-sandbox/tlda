import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { choiceTaskAnswer, isChoiceDismissInput, validateChoiceTaskDismiss } from './choice-task.mjs'
import { FleetStore } from './fleet-store.mjs'
import { choiceTaskChips, projectOwnedFleetTasks } from '../../src/shapes/fleet-task-inbox.mjs'

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-choice-dismiss-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new FleetStore(path.join(dir, 'fleet.db'))
  t.after(() => store.close())
  return store
}

function seedChoiceTask(store, { author = 'fleet:author', human = 'fleet:reader' } = {}) {
  store.upsertAgent({ id: author, friendly_name: 'author', human: false })
  store.upsertAgent({ id: human, friendly_name: 'choice-reader', human: true })
  const options = [
    { label: 'Proceed', command: 'go ahead', text: 'Ship the patch' },
    { label: 'Wait', command: 'hold off', text: 'Wait for review' },
  ]
  const ts = '2026-12-06T13:00:00.000Z'
  const chat = store.insertChoiceChat(
    { type: 'chat', from: author, to: [human], text: 'Next step?', timestamp: ts, metadata: {} },
    { sections: [{ sectionIndex: 1, title: 'Next step', options }] },
  )
  const taskId = `choice:${chat.id}:1`
  return { taskId, chatId: chat.id, author, human }
}

test('validateChoiceTaskDismiss and choiceTaskAnswer enforce mutual exclusivity and terminal states', () => {
  const baseTask = {
    id: 'choice:1:1',
    agent: 'fleet:human',
    status: 'pending',
    metadata: {
      choice: {
        messageId: 1,
        sectionIndex: 1,
        options: [{ label: 'Yes', command: 'yes' }],
      },
    },
  }

  assert.equal(isChoiceDismissInput({ dismissed: true }), true)
  assert.equal(isChoiceDismissInput({ dismissed: false }), false)
  assert.equal(isChoiceDismissInput({ optionIndex: 0 }), false)

  // Valid dismiss.
  assert.deepEqual(validateChoiceTaskDismiss(baseTask, 'fleet:human', { dismissed: true }), { replay: false, dismissed: true })

  // Non-assignee rejected.
  assert.throws(() => validateChoiceTaskDismiss(baseTask, 'fleet:other', { dismissed: true }), /Only the assignee/)

  // Mutually exclusive with optionIndex / text.
  assert.throws(() => validateChoiceTaskDismiss(baseTask, 'fleet:human', { dismissed: true, optionIndex: 0 }), /cannot include/)
  assert.throws(() => validateChoiceTaskDismiss(baseTask, 'fleet:human', { dismissed: true, text: 'hi' }), /cannot include/)
  assert.throws(() => choiceTaskAnswer(baseTask, 'fleet:human', { dismissed: false, optionIndex: 0 }), /Choose an available option/)

  // Already answered refuses dismiss.
  const answered = {
    ...baseTask,
    status: 'done',
    metadata: { choice: { ...baseTask.metadata.choice, answer: { optionIndex: 0, text: 'yes' } } },
  }
  assert.throws(() => validateChoiceTaskDismiss(answered, 'fleet:human', { dismissed: true }), /already answered/)

  // Already dismissed is idempotent for dismiss and refuses answer.
  const dismissed = {
    ...baseTask,
    status: 'done',
    metadata: { choice: { ...baseTask.metadata.choice, dismissed: true, dismissedAt: '2026-12-06T13:01:00.000Z' } },
  }
  assert.deepEqual(validateChoiceTaskDismiss(dismissed, 'fleet:human', { dismissed: true }), { replay: true, dismissed: true })
  assert.throws(() => choiceTaskAnswer(dismissed, 'fleet:human', { optionIndex: 0 }), /already dismissed/)
  assert.throws(() => choiceTaskAnswer(dismissed, 'fleet:human', { text: 'late' }), /already dismissed/)

  // Already closed/retracted without choice.dismissed refuses dismiss.
  assert.throws(() => validateChoiceTaskDismiss({ ...baseTask, status: 'done' }, 'fleet:human', { dismissed: true }), /is done/)
  assert.throws(() => validateChoiceTaskDismiss({ ...baseTask, status: 'retracted' }, 'fleet:human', { dismissed: true }), /is retracted/)
})

test('FleetStore.dismissChoiceTask closes silently, queues task delta, stays idempotent & terminal, and clears inbox/chips', (t) => {
  const store = makeStore(t)
  const { taskId, author, human } = seedChoiceTask(store)
  // Drain initial delegate delta.
  store.consumeTaskChanges()

  const beforeTasks = store.getActiveTasksByAgent(human)
  assert.equal(projectOwnedFleetTasks(beforeTasks, human).length, 1)
  assert.equal(choiceTaskChips(beforeTasks, human).length, 2)

  const emitted = []
  const unsub = store.onEvent(ev => emitted.push(ev))
  t.after(unsub)

  const res = store.dismissChoiceTask({
    taskId,
    actor: human,
    traceId: 'trace-dismiss-1',
    operationId: 'op-dismiss-1',
    timestamp: '2026-12-06T13:05:00.000Z',
  })
  assert.equal(res.replay, false)
  assert.equal(res.dismissed, true)
  assert.ok(Number.isInteger(res.eventId))

  const task = store.getTask(taskId)
  assert.equal(task.status, 'done')
  assert.equal(task.completed_at, '2026-12-06T13:05:00.000Z')
  assert.equal(task.metadata.close_reason, 'dismissed')
  assert.equal(task.metadata.closed_by, human)
  assert.equal(task.metadata.choice.dismissed, true)
  assert.equal(task.metadata.choice.dismissedAt, '2026-12-06T13:05:00.000Z')

  // Task delta queued for connected clients.
  const delta = store.consumeTaskChanges()
  assert.equal(delta.changed.length, 1)
  assert.equal(delta.changed[0].id, taskId)
  assert.equal(delta.changed[0].status, 'done')

  // Only a task_done event was emitted — zero chat messages or reports to delegator.
  assert.deepEqual(emitted.map(e => e.type), ['task_done'])
  const taskEvents = store.db.prepare('SELECT type FROM events WHERE task_id = ? ORDER BY id').all(taskId)
  assert.deepEqual(taskEvents.map(e => e.type), ['delegate', 'task_done'])
  const chatsFromHuman = store.db.prepare("SELECT id FROM events WHERE type = 'chat' AND from_id = ?").all(human)
  assert.equal(chatsFromHuman.length, 0, 'dismissing writes zero chat messages to delegator')

  // Both projectOwnedFleetTasks and choiceTaskChips drop the dismissed task.
  const allHumanTasks = [task]
  assert.equal(projectOwnedFleetTasks(allHumanTasks, human).length, 0)
  assert.equal(choiceTaskChips(allHumanTasks, human).length, 0)
  assert.equal(store.getActiveTasksByAgent(human).length, 0)

  // Repeat dismiss is idempotent and writes no second task_done event.
  const replay = store.dismissChoiceTask({ taskId, actor: human, operationId: 'op-dismiss-2' })
  assert.deepEqual(replay, { replay: true, dismissed: true })
  assert.equal(emitted.length, 1)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM events WHERE task_id = ?').get(taskId).n, 2)

  // _writeTask guard keeps a dismissed choice task terminal.
  assert.throws(
    () => store.upsertTask({ ...task, status: 'pending' }),
    /was already dismissed/,
  )
  assert.throws(
    () => store.upsertTask({
      ...task,
      metadata: { ...task.metadata, choice: { ...task.metadata.choice, dismissed: false } },
    }),
    /was already dismissed/,
  )
  assert.throws(
    () => store.upsertTask({
      ...task,
      metadata: { ...task.metadata, choice: { ...task.metadata.choice, answer: { optionIndex: 0, text: 'go ahead' } } },
    }),
    /was already dismissed/,
  )
  assert.equal(author, 'fleet:author')
})
