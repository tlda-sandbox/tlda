import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import test from 'node:test'
import { claudePaneIdentityFormat, claudeWorkspaceTrustDialog } from '../agent-launch/tmux.mjs'
import { pendingWorkspaceReview, terminalSubmitReply, workspaceReviewSource } from '../server/lib/terminal-submit.mjs'
import { workspaceAttention } from './claude-workspace-review.mjs'
import { createDaemonMintCore } from './mint-core.mjs'
import { MintStore } from './mint-store.mjs'
import { createTerminalRpc } from './terminal-rpc.mjs'

// The measured question, with the checkout replaced. Changing the selected
// row must keep the original review valid. Changing the warning must not.
const cwd = realpathSync('.')
const pane = `Accessing workspace:

${cwd}

Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source
project, or work from your team). If not, take a moment to review what's in this folder first.

Claude Code'll be able to read, edit, and execute files here.

Files here can run code and change settings without asking. Security guide

❯ No, exit
  Yes, I trust this folder

enter to confirm · esc to cancel`
const paneIdentity = '1234/$1/%12/5678/0'
const agent = { id: 'fleet:pending', metadata: { shell: true, spawn_daemon_key: 'local:testing' } }
const frame = { paneIdentity, ...claudeWorkspaceTrustDialog(pane), realWorkspace: cwd }
const attention = workspaceAttention(agent.id, frame)
const event = {
  type: attention.type, from: agent.id, recipients: ['fleet:operator'],
  metadata: { agentId: agent.id, reason: attention.reason, workspaceReview: attention.workspaceReview,
    workspaceDaemonKey: agent.metadata.spawn_daemon_key, addressed_to: ['fleet:operator'] },
}
const auth = { identity: { kind: 'operator' }, ownerId: 'fleet:operator', seat: { daemon_key: 'local:testing' }, agent, event }

test('local and reserved mints can announce a workspace once bound, before a transcript exists', async t => {
  const store = new MintStore(':memory:', { defaultEnvName: 'testing' })
  t.after(() => store.close())
  for (const reserved of [false, true]) {
    let notify
    const sent = []
    const id = reserved ? 'fleet:reserved' : 'fleet:local'
    const core = createDaemonMintCore({
      store,
      requestSeat: async () => ({ fleet_id: id }),
      launchProcess: async params => {
        notify = params.onWorkspaceTrustRequired
        assert.equal(await notify(frame), false)
        return { tmux_session: 'fleet-test', harness: 'claude', cwd }
      },
      bindSeat: async () => { assert.equal(await notify(frame), false) },
      onWorkspaceTrustRequired: (agentId, prompt) => sent.push(workspaceAttention(agentId, prompt)),
    })
    const facts = await core.mint({ fleet_id: reserved ? id : null, request_seat: !reserved })
    assert.equal(facts.fleetId, id)
    assert.equal(facts.sessionId, null)
    assert.deepEqual(sent, [])
    await notify(frame)
    assert.deepEqual(sent, [workspaceAttention(id, frame)])
  }
})

test('a local Claude shell without a spawn stamp requires the same recorded and current daemon', () => {
  const local = { ...auth, agent: { id: agent.id, metadata: { shell: true, kind: 'claude' } } }
  assert.equal(pendingWorkspaceReview(local), attention.workspaceReview)
  for (const other of [
    { seat: null }, { seat: { daemon_key: 'other:testing' } },
    { agent: { id: agent.id, metadata: { shell: true, kind: 'codex' } } },
    { event: { ...event, metadata: { ...event.metadata, workspaceDaemonKey: undefined } } },
    { event: { ...event, metadata: { ...event.metadata, workspaceDaemonKey: 'other:testing' } } },
  ]) assert.equal(pendingWorkspaceReview({ ...local, ...other }), null)
})

test('only the operator’s original pending agent, route and attention event open the review', () => {
  assert.equal(pendingWorkspaceReview(auth), attention.workspaceReview)
  assert.equal(JSON.stringify(attention).includes(cwd), false)
  assert.equal(JSON.stringify(attention).includes(paneIdentity), false)
  for (const other of [
    { identity: null }, { identity: { kind: 'student' } }, { ownerId: 'fleet:elsewhere' },
    { agent: { ...agent, dead: true } }, { agent: { ...agent, human: true } },
    { agent: { ...agent, metadata: { ...agent.metadata, shell: false } } },
    { seat: { daemon_key: 'elsewhere:testing' } }, { event: null },
    { event: { ...event, from: 'fleet:other' } }, { event: { ...event, type: 'chat' } },
    ...[undefined, 'fleet:operator', ['fleet:elsewhere'], ['fleet:operator', 'fleet:elsewhere']].map(addressed_to =>
      ({ event: { ...event, metadata: { ...event.metadata, addressed_to } } })),
    { event: { ...event, metadata: { ...event.metadata, workspaceReview: null } } },
  ]) assert.equal(pendingWorkspaceReview({ ...auth, ...other }), null)
})

test('an agent that had logged in is asked about its folder only while waking', () => {
  const woken = { ...agent, metadata: { kind: 'claude', spawn_daemon_key: 'minted-elsewhere:testing' } }
  const notice = workspaceAttention(woken.id, frame, { waking: true })
  assert.equal(notice.waking, true)
  assert.equal(Object.hasOwn(attention, 'waking'), false)
  assert.equal(workspaceReviewSource(woken, auth.seat, 'local:testing', { waking: true }), true)
  assert.equal(workspaceReviewSource(woken, auth.seat, 'local:testing'), false)
  const asked = { ...auth, agent: woken, event: { ...event, metadata: { ...event.metadata, workspaceWaking: true } } }
  assert.equal(pendingWorkspaceReview(asked), attention.workspaceReview)
  for (const other of [
    { event }, { identity: { kind: 'student' } }, { ownerId: 'fleet:elsewhere' }, { seat: { daemon_key: 'elsewhere:testing' } },
    { agent: { ...woken, dead: true } }, { agent: { ...woken, human: true } },
  ]) assert.equal(pendingWorkspaceReview({ ...asked, ...other }), null)
})

test('the daemon passes the trust question on when it wakes an agent', () => {
  const daemon = readFileSync(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
  const wake = daemon.slice(daemon.indexOf('const wakeMint = createDaemonWakeCore('), daemon.indexOf('async function rpcWake('))
  const passed = /onWorkspaceTrustRequired: (frame => facts\.fleetId\s+\? sendMsg\(.+?\)\s+: false),/s.exec(wake)
  assert.ok(passed, 'the wake launch carries onWorkspaceTrustRequired')
  const ask = facts => {
    const sent = []
    const result = new Function('facts', 'sendMsg', 'workspaceAttention', `return ${passed[1]}`)(facts, m => { sent.push(m) }, workspaceAttention)(frame)
    return { sent, result }
  }
  assert.deepEqual(ask({ fleetId: agent.id, sessionId: 'known' }).sent, [workspaceAttention(agent.id, frame, { waking: true })])
  assert.deepEqual(ask({ fleetId: agent.id, sessionId: null }).sent, [workspaceAttention(agent.id, frame)])
  assert.deepEqual(ask({ fleetId: null, sessionId: null }), { sent: [], result: false })
})

function launch(t, writable = true) {
  const seen = { paneIdentity, pane, input: [] }
  const binding = { id: agent.id, sessionId: null, sessionKind: 'claude', tmuxSession: 'fleet-pending', cwd }
  const terminal = createTerminalRpc({
    onSessionInventoryChanged() {}, log: { info() {}, warn() {} }, sendMsg() {},
    stripAnsi: value => value, detectPrompt: () => ({ type: 'auto-accept' }), promptCooldowns: new Map(), onPlanModeGone() {},
    resolveTerminalAgent: () => binding, terminalInputAllowed: writable,
    ptyModuleImpl: { spawn: () => ({
      onData(cb) { seen.output = cb }, onExit() {}, kill() {}, resize() {}, write(data) { seen.input.push(data) },
    }) },
    execFileImpl: async (_command, args) => {
      if (args.includes(claudePaneIdentityFormat)) return { stdout: seen.paneIdentity }
      if (args.includes('capture-pane')) return { stdout: seen.pane }
      return { stdout: args.includes('display-message') ? '120 40' : '' }
    },
  })
  t.after(() => terminal.stopAllTerminalWatches())
  const request = { agent_id: agent.id, workspaceReview: pendingWorkspaceReview(auth) }
  const send = data => terminalSubmitReply('op', () => terminal.handlers['terminal-input']({ ...request, data }))
  return { seen, send, binding, start: override => terminal.handlers['start-terminal-watch']({ ...request, ...override }) }
}

test('a missing transcript permits only manual decision keys on this live workspace review', async t => {
  const { start, seen, send, binding } = launch(t)
  await assert.rejects(start({ workspaceReview: null }), /unavailable/)
  await assert.rejects(start({ agent_id: 'fleet:other' }), /no longer available/)
  await assert.rejects(start({ workspaceReview: 'other' }), /no longer active/)
  assert.equal((await start()).ok, true)
  seen.output(pane)
  assert.deepEqual(seen.input, [])
  for (const text of ['y', '1', '\x1b[B\r', 'text', '\x03']) assert.ok((await send(text)).error)
  assert.equal((await send('\x1b[B')).result.ok, true)
  seen.pane = pane.replace('❯ No', '  No').replace('  Yes', '❯ Yes')
  assert.equal((await send('\r')).result.ok, true)
  seen.pane = 'Ready'
  assert.ok((await send('\r')).error)
  seen.pane = pane.replace('Files here', 'A new warning. Files here')
  assert.ok((await send('\r')).error)
  seen.pane = pane
  seen.paneIdentity = '1234/$1/%12/9999/0'
  assert.ok((await send('\r')).error)
  seen.paneIdentity = paneIdentity
  binding.cwd = realpathSync('..')
  assert.ok((await send('\r')).error)
  assert.deepEqual(seen.input, ['\x1b[B', '\r'])
})

test('the daemon input policy still applies to a live workspace review', async t => {
  const { start, seen, send } = launch(t, false)
  assert.equal((await start()).ok, true)
  assert.match((await send('\r')).error, /disabled/)
  assert.deepEqual(seen.input, [])
})
