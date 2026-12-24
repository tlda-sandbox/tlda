import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeStartupDialogAction, claudeWorkspaceTrustDialog, dismissDevchannels } from './tmux.mjs'

// Measured startup wording, with the private workspace path replaced. The
// default was No, not Yes.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-workspace-trust-'))
const cwd = path.join(root, 'paper')
fs.mkdirSync(cwd)
after(() => fs.rmSync(root, { recursive: true, force: true }))
const paneId = '%123'
const paneIdentity = '1234/$1/%123/4321/0'
const dialog = (workspace = cwd, selected = 'No') => `
 Accessing workspace:

 ${workspace}

 Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source
 project, or work from your team). If not, take a moment to review what's in this folder first.

 Claude Code'll be able to read, edit, and execute files here.

 Security guide

 ${selected === 'No' ? '❯' : ' '} No, exit
 ${selected === 'Yes' ? '❯' : ' '} Yes, I trust this folder

 Enter to confirm · Esc to cancel
`
// Plain capture of the ordinary December workspace question, with its private path replaced.
const currentDialog = (workspace = cwd, selected = 'No') => dialog(workspace, selected)
  .replace('Security guide', 'Files here can run code and change settings without asking. Security guide')
  .replace('Enter to confirm · Esc to cancel', 'enter to confirm · esc to cancel')

const flaggedDialog = currentDialog().replace(' Files here',
  ' ⚠ This folder pre-approves 2 tool permissions in .claude/settings.local.json:\n'
  + '   Read, Bash\n These will apply without asking. Only proceed if you trust this configuration.\n\n'
  + ' Trusting this folder loads .claude/settings.local.json and .mcp.json here or above (MCP servers).\n Files here')

const developmentDialog = `
  WARNING: Loading development channels

  --dangerously-load-development-channels is for local channel development only. Do not use this option to run
  channels you have downloaded off the internet.

  Please use --channels to run a list of approved channels.

  Channels: server:tlda

  ❯ 1. I am using this for local development
    2. Exit

  enter to confirm · esc to cancel
`
const composer = 'Claude ready\n❯ \n  ? for shortcuts'
function noticeFor(pane) {
  const { workspace, question } = claudeWorkspaceTrustDialog(pane)
  return { paneId, paneIdentity, workspace, realWorkspace: fs.realpathSync(workspace), question }
}

function observeStartup(screen, { launchCwd = cwd, timeoutMs = 1000, ready = () => true } = {}) {
  const notices = [], keys = []
  let now = 0, locked = false, reads = 0
  const done = dismissDevchannels('test', {
    cwd: launchCwd, paneId, paneIdentity, timeoutMs, now: () => now,
    sleep: async ms => { now += ms },
    acquireInputLock: async session => {
      assert.equal(session, 'test')
      assert.equal(locked, false)
      locked = true
      return { release: () => { locked = false } }
    },
    onWorkspaceTrustRequired: notice => ready() && notices.push(notice),
    tmuxExec: async (_socket, command, ...args) => {
      assert.equal(args[args.indexOf('-t') + 1], paneId)
      if (command === 'display-message') {
        assert.equal(args[args.lastIndexOf('-t') + 1], paneId)
        assert.ok(args.includes('capture-pane'), 'identity and frame are read in the same tmux request')
        const observed = screen({ now, reads: reads++, keys })
        return { stdout: typeof observed === 'string' ? `${paneIdentity}\n${observed}` : observed.stdout }
      }
      assert.equal(command, 'if-shell')
      assert.ok(args.includes(`#{==:#{pid}/#{session_id}/#{pane_id}/#{pane_pid}/#{pane_dead},${paneIdentity}}`))
      assert.equal(locked, true)
      keys.push({ key: args.at(-2).split(' ').at(-1), now })
      return { stdout: '' }
    },
  })
  return { done, notices, keys }
}

test('measured workspace question requires the exact mint cwd', () => {
  assert.equal(claudeStartupDialogAction(dialog(), { cwd }), 'workspace-trust')
  assert.throws(() => claudeStartupDialogAction(dialog('/other/project'), { cwd }), /displayed "\/other\/project"/)
  assert.throws(() => claudeStartupDialogAction(dialog()), /expected mint cwd null/)
  assert.equal(claudeStartupDialogAction('Some other question: Enter to confirm', { cwd }), null)
})

test('native approval after fourteen minutes continues on the original pane', async () => {
  const launch = observeStartup(({ now, keys }) => {
    if (now < 835_000) return currentDialog()
    if (now < 840_000) return currentDialog(cwd, 'Yes')
    if (now < 840_500) return ''
    return keys.length ? composer : developmentDialog
  }, { timeoutMs: 300_000 })
  assert.equal(await launch.done, true)
  assert.deepEqual(launch.notices, [noticeFor(currentDialog())])
  assert.deepEqual(launch.keys, [{ key: 'C-m', now: 840_500 }])
})

test('a prompt before seat binding is reported once and only while the same question is live', async () => {
  for (const next of [currentDialog(cwd, 'Yes'), flaggedDialog, composer]) {
    let bound = false
    const launch = observeStartup(({ reads }) => {
      bound = reads > 0
      return [currentDialog(), next, next][reads] ?? { stdout: '' }
    }, { ready: () => bound })
    await launch.done
    assert.deepEqual(launch.notices, next === currentDialog(cwd, 'Yes') ? [noticeFor(next)] : [])
    assert.deepEqual(launch.keys, [])
  }
})

test('pretrusted startup confirms the measured channel dialog without a workspace notice', async () => {
  const launch = observeStartup(({ keys }) => keys.length ? composer : developmentDialog, { timeoutMs: 5000 })
  assert.equal(await launch.done, true)
  assert.deepEqual(launch.notices, [])
  assert.deepEqual(launch.keys, [{ key: 'C-m', now: 0 }])
})

test('a complete warning-bearing workspace question is reported for the owner without input', async () => {
  const launch = observeStartup(({ reads }) => reads === 0 ? flaggedDialog : { stdout: '1234/$1/%123/4321/1\n' })
  assert.equal(await launch.done, false)
  assert.deepEqual(launch.notices, [noticeFor(flaggedDialog)])
  assert.deepEqual(launch.keys, [])
})

test('incomplete, stale and altered workspace questions do not prompt or receive input', async () => {
  const incomplete = currentDialog(cwd, 'Yes').replace('enter to confirm · esc to cancel', '')
  const changedQuestion = currentDialog(cwd, 'Yes').replace('work from your team', 'an unknown checkout')
  for (const pane of [incomplete, changedQuestion, `${currentDialog()}\n${composer}`]) {
    assert.equal(claudeStartupDialogAction(pane, { cwd }), null)
    const launch = observeStartup(() => pane)
    assert.equal(await launch.done, false)
    assert.deepEqual(launch.notices, [])
    assert.deepEqual(launch.keys, [])
  }
})

test('a mismatched workspace names the path and receives no keypress', async () => {
  const launch = observeStartup(() => dialog('/other/project'))
  await assert.rejects(launch.done, /displayed "\/other\/project", expected mint cwd/)
  assert.deepEqual(launch.notices, [])
  assert.deepEqual(launch.keys, [])
})

test('a changed workspace or pane ends the pending watch', async () => {
  for (const changed of [dialog(cwd, 'Yes'), currentDialog('/other/project', 'Yes'), flaggedDialog,
    { stdout: `1234/$1/%123/4322/0\n${developmentDialog}` },
    { stdout: `2222/$1/%123/4321/0\n${developmentDialog}` },
    { stdout: `1234/$2/%123/4321/0\n${developmentDialog}` }]) {
    const launch = observeStartup(({ reads }) => [currentDialog(), changed][reads] ?? developmentDialog)
    assert.equal(await launch.done, false)
    assert.deepEqual(launch.notices, [noticeFor(currentDialog())])
    assert.deepEqual(launch.keys, [])
  }
})

test('workspace comparison uses realpath, including a symlinked mint cwd', () => {
  const alias = path.join(root, 'paper-alias')
  fs.symlinkSync(cwd, alias)
  assert.equal(claudeStartupDialogAction(dialog(fs.realpathSync(cwd)), { cwd: alias }), 'workspace-trust')
  const different = path.join(root, 'other-paper'); fs.mkdirSync(different)
  assert.throws(() => claudeStartupDialogAction(dialog(different), { cwd: alias }), /workspace trust refused/)
})

test('the notice pins a workspace symlink before either path can resolve to a different checkout', async () => {
  const alias = path.join(root, 'decision-alias')
  const other = path.join(root, 'decision-other')
  fs.mkdirSync(other)
  fs.symlinkSync(cwd, alias)
  const question = currentDialog(alias)
  const notice = noticeFor(question)
  const launch = observeStartup(({ reads }) => {
    if (reads === 1) {
      fs.unlinkSync(alias)
      fs.symlinkSync(other, alias)
    }
    return question
  }, { launchCwd: alias })
  assert.equal(await launch.done, false)
  assert.deepEqual(launch.notices, [notice])
  assert.deepEqual(launch.keys, [])
})

test('only the last contiguous live dialog supplies its workspace path', () => {
  const stale = dialog('/other/project')
  assert.equal(claudeStartupDialogAction(stale + '\n' + dialog(), { cwd }), 'workspace-trust')
  assert.throws(() => claudeStartupDialogAction(dialog() + '\n' + stale, { cwd }), /displayed "\/other\/project"/)
  assert.equal(claudeStartupDialogAction(dialog() + '\nClaude ready\n❯ ', { cwd }), null, 'an old dialog above a live composer is not current')
  assert.equal(claudeStartupDialogAction('Accessing workspace:\n/other/project\n\n' + dialog(), { cwd }), 'workspace-trust')
  assert.equal(claudeStartupDialogAction('Accessing workspace:\n/other/project\n\nSome unrelated question\nNo, exit\nYes, I trust this folder\nEnter to confirm', { cwd }), null)
  assert.equal(claudeStartupDialogAction('Loading development-channels\nI am using this for local development\nAccessing workspace:\n/other/project\nEnter to confirm', { cwd }), null, 'an incomplete workspace question never borrows an old dialog action')
})

test('the operator can compare the same exact workspace question across native selection changes', () => {
  const before = claudeWorkspaceTrustDialog(currentDialog())
  const after = claudeWorkspaceTrustDialog(currentDialog(cwd, 'Yes').replace('well-known open source\n project', 'well-known open source project'))
  assert.equal(before.selected, 'No')
  assert.equal(after.selected, 'Yes')
  assert.equal(before.question, after.question)
  assert.notEqual(before.question, claudeWorkspaceTrustDialog(flaggedDialog).question)
})

test('only the full, selected local Tilda channel frame can receive input', async () => {
  for (const changed of [
    developmentDialog.replace('server:tlda', 'server:foreign'),
    developmentDialog.replace('server:tlda', 'server:tlda, server:foreign'),
    developmentDialog.replace('Channels: server:tlda', 'Channels: server:tlda\n  server:foreign'),
    developmentDialog.replace('Channels: server:tlda', 'Channels: server:tlda\n\n  Additional warning'),
    developmentDialog.replace('  ❯ 1.', '    1.').replace('    2.', '  ❯ 2.'),
    developmentDialog.replace('enter to confirm · esc to cancel', ''),
    `${developmentDialog}\n${composer}`,
    'Resume from summary',
  ]) {
    const launch = observeStartup(({ reads }) => [currentDialog(), developmentDialog, changed][reads] ?? changed)
    assert.equal(await launch.done, false)
    assert.deepEqual(launch.keys, [])
    assert.deepEqual(launch.notices, [noticeFor(currentDialog())])
    const startsChanged = observeStartup(({ reads }) => [currentDialog(), changed][reads] ?? changed)
    assert.equal(await startsChanged.done, false)
    assert.deepEqual(startsChanged.keys, [])
  }
})
