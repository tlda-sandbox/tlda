import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { launchMintProcess } from '../agent-launch/index.mjs'
import { injectCodexPrompt } from '../agent-launch/tmux.mjs'

// disk-triage (2026-12-05): its Codex kickoff was never delivered, the mint was
// reported failed, and the Codex it started kept running for six hours, holding
// a cap slot. It never had a turn, so automatic hibernation never saw it.
function mintParams(dir, { resumeId = null, delivered = false, terminated = [] } = {}) {
  return {
    mintId: 'mint-undelivered', fleetId: 'fleet:undeliv1', name: 'undelivered',
    kind: 'codex', requestedKind: 'codex',
    modelSpec: { alias: 'test-codex', id: 'gpt-test', harness: 'codex', provider: 'openai' },
    cwd: dir, exactTmuxSession: true, tmuxSession: 'fleet-undelivered',
    ...(resumeId ? { resumeId } : {}),
    permissionGrant: { profile: 'test' },
    permissionSet: { name: 'test', operations: {
      read: { allow: ['cwd'], deny: [] }, write: { allow: ['cwd'], deny: [] }, spawn: { allow: [], deny: [] },
    } },
    acknowledgeNoSecurity: true, config: {}, activeEnvName: 'testing', machineId: 'testbox',
    recordPreSpawnSession: async () => {},
    _deps: {
      resolveApi: () => 'https://example.invalid', resolveDnsAlias: async () => null,
      spawnTmux: async () => true,
      injectCodexPrompt: async (_session, _prompt, { report }) => {
        Object.assign(report, { stage: 'not-submitted', elapsedMs: 64215, pane: '› Ask Codex to do anything' })
        return delivered
      },
      terminateTmuxSession: async (session) => { terminated.push(session); return true },
    },
  }
}

test('a fresh mint whose kickoff never landed stops the session it started', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mint-undelivered-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const terminated = []
  await assert.rejects(launchMintProcess(mintParams(dir, { terminated })), error => {
    assert.match(error.message, /kickoff was not delivered/)
    assert.match(error.message, /the session this mint started, fleet-undelivered, was stopped/)
    return true
  })
  assert.deepEqual(terminated, ['fleet-undelivered'])
})

test('only a confirmed Codex exit rejecting this resume ID ends retries for a missing session', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mint-resume-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const resumeId = '01a24504-2465-71f2-bfd1-be3673482c9c'
  const terminated = []
  for (const [reported, status, permanent] of [[resumeId, 1, true], ['other', 1, false], [resumeId, 0, false]]) {
    const params = mintParams(dir, { resumeId, terminated })
    params._deps.spawnTmux = async (_session, _cwd, _cmd, { report }) => {
      report.paneId = '%21'
      return true
    }
    const pane = `ERROR: No saved session found with ID ${reported}. Run codex resume\n`
      + '\n'.repeat(30) + `Pane is dead (status ${status}, today)`
    params._deps.injectCodexPrompt = (session, prompt, options) => injectCodexPrompt(session, prompt, {
      ...options, timeoutMs: 1000,
      tmuxExec: async (_, command, ...args) => {
        assert.equal(args[args.indexOf('-t') + 1], '%21')
        if (command === 'capture-pane') return { stdout: pane }
        assert.equal(command, 'display-message')
        return { stdout: `1 ${status} \n` }
      },
    })
    await assert.rejects(launchMintProcess(params), error => {
      assert.equal(error.code, 'launch-runtime-exited')
      assert.equal(Boolean(error.permanent), permanent)
      if (permanent) assert.ok(error.message.includes(resumeId))
      else assert.match(error.message, /pane-exited/)
      return true
    })
  }
  assert.deepEqual(terminated, [])
})

test('a wake whose kickoff never landed leaves the resumed session alone', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mint-undelivered-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const terminated = []
  await assert.rejects(launchMintProcess(mintParams(dir, { resumeId: '01a24504-2465-71f2-bfd1-be3673482c9c', terminated })), /kickoff was not delivered/)
  assert.deepEqual(terminated, [])
})

test('a delivered kickoff stops nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mint-undelivered-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const terminated = []
  await launchMintProcess(mintParams(dir, { delivered: true, terminated }))
  assert.deepEqual(terminated, [])
})
