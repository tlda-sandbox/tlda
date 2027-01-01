import test from 'node:test'
import assert from 'node:assert/strict'
import { MailboxLibrarian } from '../../shared/mailbox-librarian.ts'
import { SpawnLibrarian } from '../../shared/spawn-librarian.ts'
import { createLaunchPressureThrottle, mintPressureReporter, parseHostMemoryPressure } from '../../daemon/launch-pressure-throttle.mjs'
import { cancelStartupWaiters } from './kill-during-startup.mjs'
import { buildSpawnMailboxStatus } from './spawn-mailbox-status.mjs'
import { createMintProgressNotice, recordMintPressure } from './mint-owner-notice.mjs'

function harness(owner) {
  const sent = []
  const notify = createMintProgressNotice({ getAgent: async () => owner, chat: async (...args) => { sent.push(args) } })
  return { notify, sent }
}

test("a person's mint progress stays on the mint card and does not reach their chat", async () => {
  const { notify, sent } = harness({ id: 'fleet:skip', human: true })
  await notify({ ownerId: 'fleet:skip', id: 'mailbox:1' }, 'has not logged in yet', { type: 'spawn_no_answer' })
  assert.deepEqual(sent, [])
})

test("an agent's mint progress is chatted to it", async () => {
  const { notify, sent } = harness({ id: 'fleet:minter', human: false })
  await notify({ ownerId: 'fleet:minter', id: 'mailbox:1' }, 'has not logged in yet', { type: 'spawn_no_answer' })
  assert.deepEqual(sent, [['fleet:tlda', 'fleet:minter', 'has not logged in yet', { type: 'spawn_no_answer' }]])
})

test('two mints in one folder hold independently and retirement clears only its own notice', async () => {
  const mailboxLibrarian = new MailboxLibrarian()
  const spawnLibrarian = new SpawnLibrarian()
  const daemonKey = 'laptop:testing'
  const notices = []
  const paused = Promise.withResolvers()
  const release = Promise.withResolvers()
  let level = '2'
  const throttle = createLaunchPressureThrottle({
    probePressure: async () => parseHostMemoryPressure(level),
    sleep: () => { paused.resolve(); return release.promise },
    staggerIntervalMs: 0,
  })
  function mint(agentId) {
    const meta = { agentId, machineId: 'laptop', daemonKey }
    const entry = mailboxLibrarian.start({ kind: 'spawn', ownerId: 'fleet:pm', timeoutMs: 0, meta })
    const params = { agent_id: agentId, mailbox_id: entry.id }
    const onLifecycleEvent = mintPressureReporter(params, message => {
      const hold = recordMintPressure(mailboxLibrarian.get(message.mailbox_id), daemonKey, message, spawnLibrarian)
      if (hold) notices.push(message.agent_id)
    })
    return { poll: () => buildSpawnMailboxStatus(mailboxLibrarian.get(entry.id)),
      admitted: throttle.admit('mint', { name: agentId, cwd: '/tmp', onLifecycleEvent }) }
  }
  const first = mint('fleet:first')
  const second = mint('fleet:second')
  await paused.promise
  assert.deepEqual(notices, ['fleet:first', 'fleet:second'])
  cancelStartupWaiters({ mailboxLibrarian, spawnLibrarian }, 'fleet:first')
  assert.equal((await first.poll()).reason, 'killed')
  assert.equal((await first.poll()).launch_hold, undefined)
  assert.match((await second.poll()).launch_hold, /level 2/)
  level = '1'
  release.resolve()
  await Promise.all([first.admitted, second.admitted])
  assert.equal((await first.poll()).reason, 'killed')
  assert.equal((await second.poll()).launch_hold, null)
  const normal = mint('fleet:normal')
  await normal.admitted
  assert.equal((await normal.poll()).launch_hold, undefined)
  assert.deepEqual(notices, ['fleet:first', 'fleet:second'])
})
