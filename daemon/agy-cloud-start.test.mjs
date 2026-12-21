import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { agyCloudStartHandlers } from './agy-cloud-start.mjs'
import { createMachineRpc } from './machine-rpc.mjs'

const projectId = '47b411b0-cea0-4faa-9e0b-c48372ad2050'
const workspaceId = '47b411b0-cea0-4faa-9e0b-c48372ad2051'
const conversationId = '47b411b0-cea0-4faa-9e0b-c48372ad2052'
const otherId = '47b411b0-cea0-4faa-9e0b-c48372ad2053'
const projectFile = configDir => join(configDir, 'secrets', 'TLDA_AGY_CLOUD_PROJECT_ID_TESTING')
const resumeFooter = id => `agy --remote-agent --conversation=${id}`

function configDirectory(t, content = `${projectId}\n`) {
  const configDir = mkdtempSync(join(tmpdir(), 'agy-config-'))
  t.after(() => rmSync(configDir, { recursive: true, force: true }))
  mkdirSync(join(configDir, 'secrets'), { mode: 0o700 })
  if (content !== null) writeFileSync(projectFile(configDir), content, { mode: 0o600 })
  return configDir
}

test('the daemon refuses calls outside its opt-in project and rejects caller-supplied behavior', async t => {
  let launches = 0
  const spawnClient = () => { launches++ }
  const configDir = configDirectory(t)
  const start = agyCloudStartHandlers({ envName: 'testing', configDir, spawnClient })['agy-cloud-start']
  const release = agyCloudStartHandlers({ envName: 'release', configDir, spawnClient })['agy-cloud-start']
  for (const params of [{ projectId: otherId, workspaceId }, { projectId, workspaceId, prompt: 'caller prompt' },
    { projectId, workspaceId, model: 'caller model' }, { projectId, workspaceId, conversationId: workspaceId },
    { projectId, workspaceId, model: null }, { projectId, workspaceId, model: 'gemini-helium' },
    { projectId, workspaceId, conversationId, model: 'gemini-4-carbon-xhigh' },
    { projectId, workspaceId, model: 'gemini-helium-xhigh', effort: 'low' },
    { projectId, workspaceId: workspaceId.toUpperCase() }]) {
    assert.equal((await start(params)).state, 'refused')
  }
  assert.equal((await release({ projectId, workspaceId })).state, 'refused')
  assert.equal(launches, 0)
})

function recordLaunch(t, {
  statusId = conversationId,
  footer = resumeFooter(conversationId),
  states = ['working', 'idle'],
  exitCode = 0,
} = {}) {
  const observed = { args: [], signal: undefined }
  const spawnClient = (executable, args, { cwd }) => {
    assert.equal(executable, 'agy')
    observed.args = args
    observed.cwd = cwd
    observed.settings = JSON.parse(args[args.indexOf('--settings') + 1])
    const { statusLine } = observed.settings
    for (const state of states) {
      execFileSync('/bin/sh', ['-c', statusLine.command], {
        input: JSON.stringify({ conversation_id: statusId, agent_state: state, pending_input_count: 0,
          tool_confirmation_pending: false }),
      })
    }
    let data, exit
    return {
      onData: handler => { data = handler },
      onExit: handler => { exit = handler },
      kill(signal) {
        observed.signal = signal
        data(`\x1b[36m${footer}\x1b[0m\r\n`)
        exit({ exitCode, signal: 0 })
      },
      destroy() { exit({ exitCode: 0, signal: 0 }) },
    }
  }
  const options = { envName: 'testing', configDir: configDirectory(t), spawnClient }
  return { observed, options }
}

test('a fixed first turn sets the reservation and returns the native resume ID even when local status differs', async t => {
  const { options, observed } = recordLaunch(t, { statusId: otherId })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  const launched = start({ projectId, workspaceId })
  assert.deepEqual(await start({ projectId, workspaceId }), { state: 'refused', reason: 'workspace-start-in-progress' })
  assert.deepEqual(await launched, { state: 'started', projectId, conversationId, verified: true })
  const { args, cwd, settings, signal } = observed
  assert.equal(args.includes(`--project=${projectId}`), true)
  assert.equal(args.some(arg => arg.startsWith('--conversation=')), false)
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon')
  assert.equal(args[args.indexOf('--effort') + 1], 'low')
  assert.equal(settings.useG1Credits, false)
  assert.deepEqual(settings.trustedWorkspaces, [realpathSync(cwd)])
  assert.match(args.at(-1), new RegExp(`TLDA_AGY_WORKSPACE_ID=${workspaceId} tlda-fleet call login`))
  assert.match(args.at(-1), /tlda-fleet call inbox/)
  assert.equal(signal, 'SIGHUP')
})

test('a chosen AGY variant keeps its own effort on launch and resume with overages disabled', async t => {
  const { options, observed } = recordLaunch(t)
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  const model = 'gemini-helium-xhigh'
  for (const request of [{ projectId, workspaceId, model }, { projectId, workspaceId, conversationId, model }]) {
    assert.equal((await start(request)).state, 'started')
    assert.equal(observed.args[observed.args.indexOf('--model') + 1], model)
    assert.equal(observed.args.includes('--effort'), false)
    assert.equal(observed.settings.useG1Credits, false)
  }
})

test('a first turn requires a clean exit and an exact final footer with a distinct lowercase UUID', async t => {
  for (const input of [
    { footer: '' },
    { footer: resumeFooter(conversationId.toUpperCase()) },
    { footer: `${resumeFooter(conversationId)}\r\nunexpected trailing output` },
    { footer: resumeFooter(projectId) },
    { footer: resumeFooter(workspaceId) },
    { exitCode: 1 },
  ]) {
    const { options } = recordLaunch(t, input)
    const start = agyCloudStartHandlers(options)['agy-cloud-start']
    assert.deepEqual(await start({ projectId, workspaceId }), { state: 'unknown', reason: 'provider-release-unverified' })
  }
})

test('a resume checks the same inbox and rejects an inconsistent provider footer', async t => {
  const { options, observed } = recordLaunch(t, { footer: resumeFooter(otherId), states: ['working'] })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  assert.deepEqual(await start({ projectId, workspaceId, conversationId }),
    { state: 'unknown', reason: 'provider-release-unverified' })
  assert.equal(observed.args.includes(`--conversation=${conversationId}`), true)
  assert.equal(observed.args.at(-1).includes('TLDA_AGY_WORKSPACE_ID'), false)
  assert.match(observed.args.at(-1), /tlda-fleet call login.*tlda-fleet call inbox/)
})

test('a resume refuses to verify a different status ID even when the footer would match', async t => {
  const { options, observed } = recordLaunch(t, { statusId: otherId, states: ['working'] })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  assert.deepEqual(await start({ projectId, workspaceId, conversationId }),
    { state: 'unknown', reason: 'provider-conversation-mismatch' })
  assert.equal(observed.signal, undefined)
})

test('a machine RPC uses the private project captured at startup and releases while working', async t => {
  const { options, observed } = recordLaunch(t, { states: ['working'] })
  const replies = []
  const rpc = createMachineRpc({ sendMsg: reply => replies.push(reply) })
  rpc.register(agyCloudStartHandlers(options))
  rmSync(projectFile(options.configDir))
  const request = { type: 'rpc', op: 'agy-cloud-start', id: 'agy-1', operation_id: 'operation-1',
    fleet_operation: { sender: 'fleet:requester' }, projectId, workspaceId, conversationId }
  await rpc.handleRpc(request)
  assert.deepEqual(replies[0].result, { state: 'started', projectId, conversationId, verified: true })
  assert.equal(observed.args[observed.args.indexOf('--model') + 1], 'gemini-4-neon')
  assert.equal(observed.args[observed.args.indexOf('--effort') + 1], 'low')
  assert.equal(observed.settings.useG1Credits, false)
  assert.deepEqual(observed.settings.trustedWorkspaces, [realpathSync(observed.cwd)])
  assert.equal(observed.signal, 'SIGHUP')
  await rpc.handleRpc({ ...request, id: 'agy-2', prompt: 'caller prompt' })
  assert.deepEqual(replies[1].result, { state: 'refused', reason: 'invalid-launch-request' })
})

test('a machine RPC needs the private file even when the former environment variable is set', async t => {
  const replies = []
  const rpc = createMachineRpc({ sendMsg: reply => replies.push(reply) })
  let launches = 0
  rpc.register(agyCloudStartHandlers({
    envName: 'testing', configDir: configDirectory(t, null), env: { TLDA_AGY_CLOUD_PROJECT_ID: projectId },
    spawnClient() { launches++ },
  }))
  await rpc.handleRpc({ type: 'rpc', op: 'agy-cloud-start', id: 'agy-disabled', projectId, workspaceId })
  assert.deepEqual(replies[0].result, { state: 'refused', reason: 'launcher-disabled' })
  assert.equal(launches, 0)
})

test('a native spawn refusal is definite only before a client handle exists', async t => {
  const configDir = configDirectory(t)
  const replies = []
  const rpc = createMachineRpc({ sendMsg: reply => replies.push(reply) })
  const request = { type: 'rpc', op: 'agy-cloud-start', projectId, workspaceId }
  const nativeError = new Error('posix_spawnp failed.')
  let released = false
  rpc.register(agyCloudStartHandlers({ envName: 'testing', configDir, spawnClient() { throw nativeError } }))
  await rpc.handleRpc({ ...request, id: 'pre-spawn' })
  assert.deepEqual(replies[0].result, { state: 'refused', reason: 'client-spawn-failed' })

  rpc.register(agyCloudStartHandlers({ envName: 'testing', configDir, spawnClient() {
    return { onData() { throw nativeError }, destroy() { released = true } }
  } }))
  await rpc.handleRpc({ ...request, id: 'with-client' })
  assert.deepEqual(replies[1].result, { state: 'unknown', reason: 'launcher-failed' })
  assert.equal(released, true)
})

test('an invalid private project file disables only the testing launcher', async t => {
  const configDir = configDirectory(t)
  const file = projectFile(configDir)
  const warnings = []
  const log = { warn: warning => warnings.push(warning) }
  const replies = []
  const rpc = createMachineRpc({ sendMsg: reply => replies.push(reply) })
  let launches = 0
  const launchOptions = { configDir, log, spawnClient() { launches++ } }
  const request = { type: 'rpc', op: 'agy-cloud-start', projectId, workspaceId }

  writeFileSync(file, `${projectId.toUpperCase()}\n`)
  rpc.register(agyCloudStartHandlers({ ...launchOptions, envName: 'stable' }))
  await rpc.handleRpc({ ...request, id: 'stable' })
  assert.deepEqual(replies[0].result, { state: 'refused', reason: 'launcher-disabled' })
  assert.deepEqual(warnings, [])

  const invalidFiles = [
    ['uppercase', () => {}, /one lowercase project UUID/],
    ['two-ids', () => writeFileSync(file, `${projectId}\n${otherId}\n`), /one lowercase project UUID/],
    ['wide-file', () => { writeFileSync(file, `${projectId}\n`); chmodSync(file, 0o644) }, /mode-600 regular file/],
    ['symlink', () => { rmSync(file); symlinkSync(join(configDir, 'elsewhere'), file) }, /is a symlink/],
    ['wide-directory', () => chmodSync(join(configDir, 'secrets'), 0o755), /mode-700 directory/],
  ]
  for (const [id, prepare, expectedWarning] of invalidFiles) {
    prepare()
    rpc.register(agyCloudStartHandlers({ ...launchOptions, envName: 'testing' }))
    await rpc.handleRpc({ ...request, id })
    assert.deepEqual(replies.at(-1).result, { state: 'refused', reason: 'launcher-disabled' })
    assert.match(warnings.at(-1), expectedWarning)
    assert.equal(warnings.at(-1).includes(projectId), false)
  }
  assert.equal(launches, 0)
})
