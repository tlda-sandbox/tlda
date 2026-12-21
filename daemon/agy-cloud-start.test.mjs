import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { agyCloudStartHandlers, createAgyCloudStarter } from './agy-cloud-start.mjs'
import { createMachineRpc } from './machine-rpc.mjs'

const projectId = '47b411b0-cea0-4faa-9e0b-c48372ad2050'
const workspaceId = '47b411b0-cea0-4faa-9e0b-c48372ad2051'
const conversationId = '47b411b0-cea0-4faa-9e0b-c48372ad2052'
const otherId = '47b411b0-cea0-4faa-9e0b-c48372ad2053'
const approvedProjectId = projectId

test('the daemon refuses calls outside its opt-in project and rejects caller-supplied behavior', async () => {
  let launches = 0
  const spawnClient = () => { launches++ }
  const start = createAgyCloudStarter({ envName: 'testing', approvedProjectId, spawnClient })
  const release = createAgyCloudStarter({ envName: 'release', approvedProjectId, spawnClient })
  for (const params of [{ projectId: otherId, workspaceId }, { projectId, workspaceId, prompt: 'caller prompt' },
    { projectId, workspaceId, model: 'caller model' }, { projectId, workspaceId, conversationId: workspaceId },
    { projectId, workspaceId: workspaceId.toUpperCase() }]) {
    assert.equal((await start(params)).state, 'refused')
  }
  assert.equal((await release({ projectId, workspaceId })).state, 'refused')
  assert.equal(launches, 0)
})

function recordLaunch({ exitConversation = conversationId, states = ['working', 'idle'] } = {}) {
  const observed = { args: [], signal: undefined }
  const spawnClient = (executable, args) => {
    assert.equal(executable, 'agy')
    observed.args = args
    const { statusLine } = JSON.parse(args[args.indexOf('--settings') + 1])
    for (const state of states) {
      execFileSync('/bin/sh', ['-c', statusLine.command], {
        input: JSON.stringify({ conversation_id: conversationId, agent_state: state, pending_input_count: 0,
          tool_confirmation_pending: false }),
      })
    }
    let data, exit
    return {
      onData: handler => { data = handler },
      onExit: handler => { exit = handler },
      kill(signal) {
        observed.signal = signal
        data(`\x1b[36magy --remote-agent --conversation=${exitConversation}\x1b[0m\r\n`)
        exit({ exitCode: 0, signal: 0 })
      },
      destroy() { exit({ exitCode: 0, signal: 0 }) },
    }
  }
  const options = { envName: 'testing', approvedProjectId, spawnClient }
  return { start: createAgyCloudStarter(options), observed, options }
}

test('a fixed first turn sets the reservation and returns only a matching native resume ID', async () => {
  const { start, observed } = recordLaunch()
  const launched = start({ projectId, workspaceId })
  assert.deepEqual(await start({ projectId, workspaceId }), { state: 'refused', reason: 'workspace-start-in-progress' })
  assert.deepEqual(await launched, { state: 'started', projectId, conversationId, verified: true })
  const { args, signal } = observed
  assert.equal(args.includes(`--project=${projectId}`), true)
  assert.equal(args.some(arg => arg.startsWith('--conversation=')), false)
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon')
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).useG1Credits, false)
  assert.match(args.at(-1), new RegExp(`TLDA_AGY_WORKSPACE_ID=${workspaceId} tlda-fleet call login`))
  assert.match(args.at(-1), /tlda-fleet call inbox/)
  assert.equal(signal, 'SIGHUP')
})

test('a resume checks the same inbox and rejects an inconsistent provider footer', async () => {
  const { start, observed } = recordLaunch({ exitConversation: otherId, states: ['working'] })
  assert.deepEqual(await start({ projectId, workspaceId, conversationId }),
    { state: 'unknown', reason: 'provider-release-unverified' })
  assert.equal(observed.args.includes(`--conversation=${conversationId}`), true)
  assert.equal(observed.args.at(-1).includes('TLDA_AGY_WORKSPACE_ID'), false)
  assert.match(observed.args.at(-1), /tlda-fleet call login.*tlda-fleet call inbox/)
})

test('a machine RPC resume releases while working and rejects unexpected request fields', async () => {
  const { options, observed } = recordLaunch({ states: ['working'] })
  const replies = []
  const rpc = createMachineRpc({ sendMsg: reply => replies.push(reply) })
  rpc.register(agyCloudStartHandlers(options))
  const request = { type: 'rpc', op: 'agy-cloud-start', id: 'agy-1', operation_id: 'operation-1',
    fleet_operation: { sender: 'fleet:requester' }, projectId, workspaceId, conversationId }
  await rpc.handleRpc(request)
  assert.deepEqual(replies[0].result, { state: 'started', projectId, conversationId, verified: true })
  assert.equal(observed.signal, 'SIGHUP')
  await rpc.handleRpc({ ...request, id: 'agy-2', prompt: 'caller prompt' })
  assert.deepEqual(replies[1].result, { state: 'refused', reason: 'invalid-launch-request' })
})

test('a machine RPC needs the daemon setting even when the former environment variable is set', async () => {
  const replies = []
  const rpc = createMachineRpc({ sendMsg: reply => replies.push(reply) })
  let launches = 0
  rpc.register(agyCloudStartHandlers({
    envName: 'testing', env: { TLDA_AGY_CLOUD_PROJECT_ID: projectId },
    spawnClient() { launches++ },
  }))
  await rpc.handleRpc({ type: 'rpc', op: 'agy-cloud-start', id: 'agy-disabled', projectId, workspaceId })
  assert.deepEqual(replies[0].result, { state: 'refused', reason: 'launcher-disabled' })
  assert.equal(launches, 0)
})
