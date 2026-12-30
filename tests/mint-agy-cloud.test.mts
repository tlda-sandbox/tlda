import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { AGY_CLOUD_MODELS, DEFAULT_AGY_CLOUD_MODEL } from '../shared/agy-cloud-model.mjs'
import { createFleetOperationTransport } from '../shared/fleet-operation-transport.mjs'
import { AGY_CLOUD_CHOICE, AGY_CLOUD_TOKEN, cloudMailboxReadError, cloudMint, cloudMintOutcome, cloudOffer, cloudReceipt } from '../src/fleet/agy-cloud-mint.ts'
import { confirmedMintAgent } from '../src/fleet/mint-outcome.ts'

const humanId = 'fleet:reader'
const machine = 'provider-example'
const account = 'author.two'
const offer = {
  machine, defaultAccount: 'author.one',
  accounts: [
    { name: 'author.one', available: true },
    { name: account, available: true },
    { name: 'author.three', available: false, reason: 'Launcher disconnected' },
  ],
}
const selection = { humanId, machine, account }
const input = `${AGY_CLOUD_TOKEN} marmalade`
const request = { machine: { name: machine, account }, name: 'marmalade', model: DEFAULT_AGY_CLOUD_MODEL }
const launch = { humanId, request }

test('only one unambiguous named offer enables the cloud picker', () => {
  assert.deepEqual(cloudOffer(offer), offer)
  for (const data of [null, {}, { machine, accounts: [] }, { ...offer, machine: null },
    { ...offer, defaultAccount: 'unknown' }, { ...offer, accounts: ['author.one'] },
    { ...offer, accounts: [...offer.accounts, { name: 'authorone', available: true }] },
    { ...offer, accounts: [{ name: 'author.one', available: 'true' }] }]) {
    assert.equal(cloudOffer(data), null)
  }
})

test('project names never select cloud and a stale cloud draft never becomes local', () => {
  for (const project of ['AGY Cloud', 'agy-cloud', AGY_CLOUD_TOKEN, machine]) {
    assert.notEqual(project, AGY_CLOUD_CHOICE)
    assert.equal(cloudMint(project, null, offer, humanId), null)
  }
  for (const next of [null, { ...offer, machine: 'other' }, { ...offer, accounts: offer.accounts.slice(0, 1) }]) {
    assert.ok(cloudMint(input, selection, next, humanId)?.error)
  }
  assert.ok(cloudMint(input, selection, offer, 'fleet:another')?.error)
  assert.ok(cloudMint('paper marmalade', selection, offer, humanId)?.error)
  assert.ok(cloudMint('', selection, offer, humanId)?.error)
})

test('the cloud choice precedes loading, error and project rows and cannot expose Retry', () => {
  const source = readFileSync(new URL('../src/shapes/FleetAgentsShape.tsx', import.meta.url), 'utf8')
  const choices = source.slice(source.indexOf('<div className="fleet-agents-mint-choices"'), source.indexOf('{selectedSeatVerdict && ('))
  assert.match(choices, /\{showCloud && \([\s\S]*>AGY Cloud<\/button>[\s\S]*mintProjectsLoading[\s\S]*projectCandidateRows/)
  assert.match(source, /if \(showCloud\) segCandidates\.unshift\(AGY_CLOUD_CHOICE\)/)
  assert.match(source, /showActions && isError && !opt\.cloud && \([\s\S]*>Retry<\/button>/)
})

test('only an exact configured account and supported model with effort enter the launch', () => {
  assert.equal(DEFAULT_AGY_CLOUD_MODEL, 'gemini-4-neon-low')
  assert.deepEqual(cloudMint(input, selection, offer, humanId), { launch })
  for (const model of AGY_CLOUD_MODELS) {
    const typed = `${input} ${model} account:author.one`
    assert.deepEqual(cloudMint(typed, selection, offer, humanId)?.launch?.request,
      { machine: { name: machine, account: 'author.one' }, name: request.name, model })
  }
  for (const token of ['account:', 'account:unknown', 'account:authortwo', 'account:author.one account:author.two',
    'machine:local', 'seat:team', 'force:true', 'effort:high', 'gemini-4-carbon-xhigh', 'opus', `${request.model} extra`]) {
    assert.ok(cloudMint(`${input} ${token}`, selection, offer, humanId)?.error, token)
  }
  assert.match(cloudMint(`${input} account:author.three`, selection, offer, humanId)!.error!, /Launcher disconnected/)
})

const ids = { agent_id: 'fleet:reserved', mailbox_id: 'mailbox' }
const pending = { ok: true, pending: true, status: 'pending', ...ids, account, model: request.model, name: request.name, launched_by: humanId }
const expected = { account, agentId: ids.agent_id, mailboxId: ids.mailbox_id }
const completed = { ok: true, status: 'completed', ...ids, cloud_provider: 'agy', account }

test('only the initiating person sees a cloud receipt until a confirmed agent is visible', () => {
  const agent = { id: ids.agent_id }
  const row = { cloud: launch, ...cloudMintOutcome(completed, expected) }
  assert.match(cloudReceipt(row, humanId, [])!, /marmalade · Launched/)
  assert.equal(cloudReceipt(row, humanId, [agent]), null)
  assert.equal(cloudReceipt(row, 'fleet:another', []), null)
  assert.equal(cloudReceipt({ status: 'spawning' }, humanId, []), null)
  assert.match(cloudReceipt({ ...row, status: 'spawning' }, humanId, [agent])!, /Minting/)
  for (const status of ['error', 'unconfirmed'] as const) {
    assert.match(cloudReceipt({ ...row, status, errorMessage: 'account-mismatch' }, humanId, [agent])!, /account-mismatch/)
  }
})

test('only the exact AGY mailbox can confirm a named launch', () => {
  const agent = { id: ids.agent_id }
  const outcome = cloudMintOutcome(pending, launch)
  assert.equal(outcome.status, 'spawning')
  assert.equal(confirmedMintAgent(outcome, [agent]), undefined)
  for (const invalid of [completed, { ...pending, account: undefined }, { ...pending, model: 'other' },
    { ...pending, pending: false }, { ...pending, mailbox_id: '' }, { ...pending, launched_by: 'fleet:another' }]) {
    assert.equal(cloudMintOutcome(invalid, launch).status, 'unconfirmed')
  }
  assert.equal(confirmedMintAgent(cloudMintOutcome(completed, expected), [agent]), agent)
  for (const change of [{ account: undefined }, { account: 'author.one' }, { mailbox_id: 'another' },
    { agent_id: 'other' }, { cloud_provider: 'other' }, { queued: true }, { status: 'indeterminate' },
    { status: 'unknown' }, { status: 'expired' }]) {
    assert.equal(cloudMintOutcome({ ...completed, ...change }, expected).status, 'unconfirmed')
  }
  const refused = cloudMintOutcome({ ...completed, status: 'failed', error: 'account-mismatch' }, expected)
  assert.equal(refused.status, 'error')
  assert.equal(refused.errorMessage, 'account-mismatch')
})

test('the original mailbox survives a transport loss but a rejected or unknown read ends polling', () => {
  const row = { cloud: launch, ...cloudMintOutcome(pending, launch) }
  const lost = { ...row, ...cloudMailboxReadError(new Error('socket lost')) }
  assert.equal(lost.status, 'spawning')
  assert.equal(lost.mailboxId, ids.mailbox_id)
  assert.equal(lost.agentId, ids.agent_id)
  assert.match(cloudReceipt(lost, humanId, [])!, /socket lost/)
  assert.equal(cloudReceipt(lost, 'fleet:another', []), null)
  assert.equal(cloudMintOutcome(completed, expected).status, 'completed')
  assert.equal(cloudMintOutcome({ ok: true, status: 'unknown' }, expected).status, 'unconfirmed')
  assert.equal(cloudMailboxReadError({ fleetServerRejected: true, message: 'denied' }).status, 'unconfirmed')
})

test('the browser sends cloud once on the current human socket, with a deadline and no outbox', async () => {
  // Run the browser's write functions with the real transport and recording
  // adapters. This source check opens no browser, network connection or session.
  const source = readFileSync(new URL('../src/fleet/fleet-data.mjs', import.meta.url), 'utf8')
  const writes = source.slice(source.indexOf('export function spawnAgent('), source.indexOf('export function renameAgent('))
  const calls: any[] = []
  const transport = createFleetOperationTransport({
    resolveSender: () => humanId,
    sendDurable: (...args) => calls.push(args),
    sendEphemeral: async (...args) => { calls.push(args); throw new Error('lost reply') },
  })
  const bind = new Function('browserFleetTransport', '_humanId', '_socketHumanId', '_ws', 'WS_REQUEST_IDLE_MS',
    writes.replaceAll('export ', '') + '\nreturn { spawnAgent, launchAgyCloud, getSpawnMailbox }')
  const socket = { readyState: 1 }
  const data = bind(transport, humanId, humanId, socket, 45000)
  await assert.rejects(bind(transport, humanId, null, socket, 45000).launchAgyCloud(humanId, request))
  await assert.rejects(data.launchAgyCloud('fleet:another', request))
  socket.readyState = 3
  await assert.rejects(data.launchAgyCloud(humanId, request))
  assert.equal(calls.length, 0)
  socket.readyState = 1
  await assert.rejects(data.launchAgyCloud(humanId, { ...request, project: 'paper', force: true, seat: 'local' }), /lost reply/)
  assert.equal(calls.length, 1)
  const [op, body, options] = calls[0]
  assert.equal(op, 'cloud-launch')
  assert.deepEqual(body, request)
  assert.equal(options.envelope.sender, humanId)
  assert.equal(options.mode, 'ephemeral')
  assert.ok(options.operationId)
  assert.equal(options.deadlineMs, 45000)
  socket.readyState = 3
  await assert.rejects(data.getSpawnMailbox(ids.mailbox_id, humanId))
  socket.readyState = 1
  await assert.rejects(bind(transport, humanId, null, socket, 45000).getSpawnMailbox(ids.mailbox_id, humanId))
  await assert.rejects(data.getSpawnMailbox(ids.mailbox_id, 'fleet:another'))
  assert.equal(calls.length, 1)
  await assert.rejects(data.getSpawnMailbox(ids.mailbox_id, humanId), /lost reply/)
  assert.equal(calls[1][0], 'spawn-mailbox')
  assert.deepEqual(calls[1][1], { mailbox_id: ids.mailbox_id })
  assert.equal(calls[1][2].deadlineMs, 45000)
  data.spawnAgent('local-model', 'agy-cloud', 'cat', { effort: 'high' }, { machine: 'desk:test', claudeCenter: 'team', force: true })
  assert.equal(calls[2][0], 'spawn')
  assert.equal(calls[2][2].mode, 'durable')
  assert.deepEqual(calls[2][1], { fresh: true, model: 'local-model', project: 'agy-cloud', name: 'cat',
    effort: 'high', force: true, machine: 'desk:test', claudeCenter: 'team' })
})
