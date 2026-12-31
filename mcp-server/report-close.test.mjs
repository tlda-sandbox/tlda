import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:report-agent'
const configDir = mkdtempSync(join(tmpdir(), 'report-close-bindings-'))
process.env.TLDA_CONFIG_DIR = configDir
process.env.TLDA_ENV = 'report-close-test'
writeFileSync(join(configDir, 'daemon.yaml'), [
  'environments:',
  '  default: report-close-test',
  '  values:',
  '    report-close-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')

test('report closes through the durable fleet operation without creating a source project', async () => {
  const calls = []
  __setFleetTransportForTest({
    ephemeral: async (operation, payload) => {
      calls.push({ operation, payload })
      if (operation === 'task-by-id') {
        return { task: { id: 'task-1', agent: 'fleet:report-agent', description: 'Focused task' } }
      }
      throw new Error(`unexpected ephemeral operation ${operation}`)
    },
    durable: async (operation, payload) => {
      calls.push({ operation, payload })
      assert.equal(operation, 'report-close')
      return { task_description: 'Focused task', close_event_id: 'event-1' }
    },
  })

  const result = await handleFleetTool('report', {
    task_id: 'task-1',
    summary: 'Implemented and verified the focused change.',
    close: true,
  })

  assert.equal(result.isError, undefined)
  assert.deepEqual(
    calls.map(call => call.operation),
    ['task-by-id', 'report-close'],
  )
  assert.match(result.content[0].text, /Report accepted\. Closed task: Focused task\./)
  assert.doesNotMatch(result.content[0].text, /Report (?:pushed|share)/)
})

// A reviewer recording a PASS verdict sets `pass: true` as a matter of course,
// and `close: false` because the task must stay open. These assert the wire
// `close` field, which is what the server acts on.
function transportRecording(calls, quietSupported = true) {
  __setFleetTransportForTest({
    ephemeral: async (operation, payload) => {
      calls.push({ operation, payload })
      if (operation === 'task-by-id') {
        return { task: { id: 'task-1', agent: 'fleet:report-agent', description: 'Focused task' }, quiet_close_supported: quietSupported }
      }
      throw new Error(`unexpected ephemeral operation ${operation}`)
    },
    durable: async (operation, payload) => {
      calls.push({ operation, payload })
      return { task_description: 'Focused task', close_event_id: 'event-1' }
    },
  })
}

test('quiet closing carries the note, reason and approval without changing the ordinary request', async () => {
  const calls = []
  transportRecording(calls)
  const args = { task_id: 'task-1', summary: 'Replaced by the current review.', reason: 'superseded', close: true, approval_id: 45 }
  const quiet = await handleFleetTool('report', { ...args, quiet: true })
  assert.equal(quiet.isError, undefined)
  await handleFleetTool('report', args)
  const [first, normal] = calls.filter(call => call.operation === 'report-close').map(call => call.payload)
  assert.equal(first.quiet, true)
  for (const [key, value] of Object.entries(args)) assert.equal(first[key], value)
  assert.equal(normal.quiet, undefined)
  assert.notEqual(first.operation_id, normal.operation_id)
})

test('a quiet close on an older server never falls back to sending a chat', async () => {
  const calls = []
  transportRecording(calls, false)
  const result = await handleFleetTool('report', { task_id: 'task-1', summary: 'Finished', close: true, quiet: true })
  assert.equal(result.isError, true)
  assert.equal(calls.some(call => call.operation === 'report-close'), false)
})

test('quiet without a close cannot accidentally send a progress report', async () => {
  const calls = []
  transportRecording(calls)
  const result = await handleFleetTool('report', { task_id: 'task-1', summary: 'No notice', quiet: true })
  assert.equal(result.isError, true)
  assert.equal(calls.some(call => call.operation === 'report-close'), false)
})

test('an explicit close: false leaves the task open even when pass: true is also set', async () => {
  const calls = []
  transportRecording(calls)

  const result = await handleFleetTool('report', {
    task_id: 'task-1',
    summary: 'PASS for the packet. This task remains open: live delivery is not done.',
    close: false,
    pass: true,
  })

  assert.equal(result.isError, undefined)
  const reportCall = calls.find(call => call.operation === 'report-close')
  assert.equal(reportCall.payload.close, false, 'close: false must reach the server as false')
  assert.match(result.content[0].text, /Report accepted for task: Focused task\./)
  assert.doesNotMatch(result.content[0].text, /Closed task/)
})

test('pass: true on its own still closes, which is the only thing pass does', async () => {
  const calls = []
  transportRecording(calls)

  const result = await handleFleetTool('report', {
    task_id: 'task-1',
    summary: 'Self-review passed and the work is finished.',
    pass: true,
  })

  const reportCall = calls.find(call => call.operation === 'report-close')
  assert.equal(reportCall.payload.close, true, 'pass: true with close omitted still requests close')
  assert.match(result.content[0].text, /Report accepted\. Closed task: Focused task\./)
})

test('close: true still closes when pass is absent', async () => {
  const calls = []
  transportRecording(calls)

  const result = await handleFleetTool('report', {
    task_id: 'task-1',
    summary: 'Implemented and verified the focused change.',
    close: true,
  })

  const reportCall = calls.find(call => call.operation === 'report-close')
  assert.equal(reportCall.payload.close, true)
  assert.match(result.content[0].text, /Report accepted\. Closed task: Focused task\./)
})
