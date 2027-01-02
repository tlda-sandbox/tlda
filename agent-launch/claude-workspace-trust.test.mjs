import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeStartupDialogAction, dismissDevchannels } from './tmux.mjs'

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
function observeStartup(screen, { launchCwd = cwd, timeoutMs = 60_000, lock = () => {} } = {}) {
  const keys = [], problems = [], problemTimes = []
  let now = 0, locked = false, reads = 0
  const done = dismissDevchannels('test', {
    cwd: launchCwd, paneId, paneIdentity, timeoutMs, now: () => now,
    sleep: async ms => { now += ms },
    onStartupProblem: problem => {
      problems.push(problem)
      problemTimes.push(now)
    },
    acquireInputLock: async session => {
      assert.equal(session, 'test')
      assert.equal(locked, false)
      lock(now)
      locked = true
      return { release: () => { locked = false } }
    },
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
  return { done, keys, problems, problemTimes }
}

test('measured workspace question requires the exact mint cwd', () => {
  assert.equal(claudeStartupDialogAction(dialog(), { cwd }), 'workspace-trust')
  assert.throws(() => claudeStartupDialogAction(dialog('/other/project'), { cwd }), /trust "\/other\/project"/)
  assert.throws(() => claudeStartupDialogAction(dialog()), /started in null/)
  assert.equal(claudeStartupDialogAction('Some other question: Enter to confirm', { cwd }), null)
})

// A folder's screens in order: each key moves the choice or answers it.
const answered = (first, next = developmentDialog) => ({ keys }) => {
  const pressed = keys.map(({ key }) => key)
  if (!pressed.includes('Enter')) return pressed.some(key => key === 'Down' || key === 'Up') ? first.replace(/^( *)❯( .*)$/m, '$1 $2').replace(/^( *) (( *\d+\.)? Yes)/m, '$1❯$2') : first
  return pressed.includes('C-m') ? composer : next
}

test('the launch folder is trusted without a person, whatever warnings it carries', async () => {
  for (const first of [dialog(), currentDialog(), flaggedDialog]) {
    const launch = observeStartup(answered(first))
    assert.equal(await launch.done, true)
    assert.deepEqual(launch.keys.map(({ key }) => key), ['Down', 'Enter', 'C-m'])
  }
  const chosen = observeStartup(answered(currentDialog(cwd, 'Yes')))
  assert.equal(await chosen.done, true)
  assert.deepEqual(chosen.keys.map(({ key }) => key), ['Enter', 'C-m'])
})

test('a reworded question is still answered', async () => {
  const reworded = `
 Accessing workspace

 ${cwd}

 Do you know who wrote the files in this folder?

 ❯ 1. No, take me back
   2. Yes, I trust this folder and its settings

 press enter to choose
`
  const upward = `\n Accessing workspace:\n\n ${cwd}\n\n Safe?\n\n   Yes, I trust this folder\n ❯ No, exit\n`
  for (const [first, move] of [[reworded, 'Down'], [upward, 'Up']]) {
    const launch = observeStartup(answered(first))
    assert.equal(await launch.done, true)
    assert.deepEqual(launch.keys.map(({ key }) => key), [move, 'Enter', 'C-m'])
  }
})

test('a folder whose path Claude wraps is recognized', () => {
  const long = path.join(root, 'a long folder name', 'x'.repeat(40))
  fs.mkdirSync(long, { recursive: true })
  const inName = long.length - 20, atSpace = long.indexOf(' folder')
  for (const wrapped of [`${long.slice(0, inName)}\n ${long.slice(inName)}`, `${long.slice(0, atSpace)}\n ${long.slice(atSpace + 1)}`]) {
    assert.equal(claudeStartupDialogAction(currentDialog(wrapped), { cwd: long }), 'workspace-trust')
  }
})

test('a slow machine is answered when its question arrives, and not twice', async () => {
  const launch = observeStartup(({ now, keys }) => {
    if (now < 90_000) return ''
    if (!keys.length) return currentDialog()
    const enter = keys.find(({ key }) => key === 'Enter')
    if (!enter || now < enter.now + 3500) return currentDialog(cwd, 'Yes')
    return keys.at(-1).key === 'C-m' ? composer : developmentDialog
  }, { timeoutMs: 300_000 })
  assert.equal(await launch.done, true)
  assert.deepEqual(launch.keys.map(({ key }) => key), ['Down', 'Enter', 'C-m'])
})

test('a busy input lock is tried again', async () => {
  const launch = observeStartup(answered(currentDialog()), { lock: now => {
    if (now < 3000) throw Object.assign(new Error('busy'), { code: 'PANE_INPUT_LOCK_TIMEOUT' })
  } })
  assert.equal(await launch.done, true)
  assert.deepEqual(launch.keys.map(({ key }) => key), ['Down', 'Enter', 'C-m'])
})

test('pretrusted startup confirms the measured channel dialog', async () => {
  const capitalized = developmentDialog.replace('enter to confirm · esc to cancel', 'Enter to confirm · Esc to cancel')
  for (const pane of [developmentDialog, capitalized]) {
    const launch = observeStartup(({ keys }) => keys.length ? composer : pane)
    assert.equal(await launch.done, true)
    assert.deepEqual(launch.keys, [{ key: 'C-m', now: 0 }])
    assert.deepEqual(launch.problems, [])
  }
})

test('a stale or unreadable workspace question receives no input', async () => {
  const noFolder = currentDialog().replace(cwd, 'some folder')
  const noChoice = currentDialog().replace('❯', ' ')
  const noTrust = currentDialog().replace('Yes, I trust this folder', 'Continue')
  for (const pane of [noFolder, noChoice, noTrust, `${currentDialog()}\n${composer}`]) {
    assert.equal(claudeStartupDialogAction(pane, { cwd }), null)
    const launch = observeStartup(() => pane, { timeoutMs: 20_000 })
    assert.equal(await launch.done, false)
    assert.deepEqual(launch.keys, [])
  }
})

test('a mismatched workspace names the path and receives no keypress', async () => {
  const launch = observeStartup(() => dialog('/other/project'))
  await assert.rejects(launch.done, /trust "\/other\/project", but this agent was started in/)
  assert.deepEqual(launch.keys, [])
})

test('a question that changes to another folder, or a replaced pane, receives no Enter', async () => {
  const other = observeStartup(({ keys }) => keys.length ? currentDialog('/other/project', 'Yes') : currentDialog())
  await assert.rejects(other.done, /trust "\/other\/project"/)
  assert.deepEqual(other.keys.map(({ key }) => key), ['Down'])
  for (const identity of ['1234/$1/%123/4322/0', '2222/$1/%123/4321/0', '1234/$2/%123/4321/0', '1234/$1/%123/4321/1']) {
    const launch = observeStartup(({ keys }) => keys.length ? { stdout: `${identity}\n${currentDialog(cwd, 'Yes')}` } : currentDialog())
    assert.equal(await launch.done, false)
    assert.deepEqual(launch.keys.map(({ key }) => key), ['Down'])
  }
})

test('workspace comparison uses realpath, including a symlinked mint cwd', () => {
  const alias = path.join(root, 'paper-alias')
  fs.symlinkSync(cwd, alias)
  assert.equal(claudeStartupDialogAction(dialog(fs.realpathSync(cwd)), { cwd: alias }), 'workspace-trust')
  const different = path.join(root, 'other-paper'); fs.mkdirSync(different)
  assert.throws(() => claudeStartupDialogAction(dialog(different), { cwd: alias }), /Claude asked whether to trust/)
})

test('a workspace symlink repointed before the answer is refused', async () => {
  const alias = path.join(root, 'decision-alias')
  const other = path.join(root, 'decision-other')
  fs.mkdirSync(other)
  fs.symlinkSync(cwd, alias)
  const launch = observeStartup(({ keys }) => {
    if (keys.length) {
      fs.unlinkSync(alias)
      fs.symlinkSync(other, alias)
    }
    return currentDialog(alias, keys.length ? 'Yes' : 'No')
  }, { launchCwd: cwd })
  await assert.rejects(launch.done, /Claude asked whether to trust/)
  assert.deepEqual(launch.keys.map(({ key }) => key), ['Down'])
})

test('only the last contiguous live dialog supplies its workspace path', () => {
  const stale = dialog('/other/project')
  assert.equal(claudeStartupDialogAction(stale + '\n' + dialog(), { cwd }), 'workspace-trust')
  assert.throws(() => claudeStartupDialogAction(dialog() + '\n' + stale, { cwd }), /trust "\/other\/project"/)
  assert.equal(claudeStartupDialogAction(dialog() + '\nClaude ready\n❯ ', { cwd }), null, 'an old dialog above a live composer is not current')
  assert.equal(claudeStartupDialogAction('Accessing workspace:\n/other/project\n\n' + dialog(), { cwd }), 'workspace-trust')
  assert.equal(claudeStartupDialogAction('Accessing workspace:\n/other/project\n\nSome unrelated question\nNo, exit\nYes, I trust this folder\nEnter to confirm', { cwd }), null)
  assert.equal(claudeStartupDialogAction('Loading development-channels\nI am using this for local development\nAccessing workspace:\n/other/project\nEnter to confirm', { cwd }), null, 'an incomplete workspace question never borrows an old dialog action')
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
  ]) {
    const launch = observeStartup(() => changed, { timeoutMs: 20_000 })
    assert.equal(await launch.done, false)
    assert.deepEqual(launch.keys, [])
  }
})

// Screens captured from Claude 2.1.352.
const oneServer = `
  New MCP server found in this project: alpha

  MCP servers may execute code or access system resources. All tool calls require approval. Learn more in the MCP
  documentation.

    Use this MCP server
    Use this and all future MCP servers in this project
  ❯ Continue without using this MCP server

  enter to confirm · esc to reject
`
const twoServers = `
  2 new MCP servers found in this project
  Select any you wish to enable.

  MCP servers may execute code or access system resources. All tool calls require approval. Learn more in the MCP
  documentation.

  ❯ [✔] alpha
    [✔] beta

       Enable selected

  space to select · esc to reject all
`
const externalImports = (selected = 'No') => `
  Allow external CLAUDE.md file imports?

  This project's CLAUDE.md or .claude/rules imports files outside the current working directory. Never allow this for
  third-party repositories.

  External imports:
    /papers/shared/note.md

  Important: Only use Claude Code with files you trust. Accessing untrusted files may pose security risks
  https://code.claude.com/docs/en/security

  ${selected === 'No' ? '❯' : ' '} No, disable external imports
  ${selected === 'Yes' ? '❯' : ' '} Yes, allow external imports

  enter to confirm · esc to disable
`

test('every question Claude asks before it starts is answered, one after another', async () => {
  for (const servers of [oneServer, twoServers]) {
    const launch = observeStartup(({ keys }) => [
      currentDialog(), currentDialog(cwd, 'Yes'), servers, externalImports(), externalImports('Yes'), developmentDialog, composer,
    ][keys.length])
    assert.equal(await launch.done, true)
    assert.deepEqual(launch.keys.map(({ key }) => key), ['Down', 'Enter', 'Escape', 'Down', 'Enter', 'C-m'])
    assert.deepEqual(launch.problems, [])
  }
})

test('the full conversation is resumed, whether or not the choices are numbered', async () => {
  for (const [one, two] of [['1. ', '2. '], ['', '']]) {
    const question = selected => `
  This session is 3h old and 412k tokens.

  ${selected === 1 ? '❯' : ' '} ${one}Resume from summary (instant, recommended)
  ${selected === 2 ? '❯' : ' '} ${two}Resume full session as-is

  enter to confirm · esc to cancel
`
    const launch = observeStartup(({ keys }) => [developmentDialog, question(1), question(2), composer][keys.length])
    assert.equal(await launch.done, true)
    assert.deepEqual(launch.keys.map(({ key }) => key), ['C-m', 'Down', 'Enter'])
  }
})

test('a question left in the scrollback, or quoted in the conversation, receives no key', async () => {
  for (const past of [oneServer, twoServers, externalImports()]) {
    const launch = observeStartup(() => `${past}\n${composer}`)
    assert.equal(await launch.done, false)
    assert.deepEqual(launch.keys, [])
  }
})

test('a question the launcher does not answer is passed on once, and never answered', async () => {
  const question = `
 Detected a custom API key in your environment

 Do you want to use this API key?

   Yes
 ❯ No (recommended)

 enter to confirm · esc to cancel
`
  const launch = observeStartup(answered(currentDialog(), question))
  assert.equal(await launch.done, false)
  assert.deepEqual(launch.keys.map(({ key }) => key), ['Down', 'Enter'])
  assert.deepEqual(launch.problems, [{ stopped: false, text: question.trim() }])
  const passing = observeStartup(({ now }) => now < 10_000 ? question : composer)
  assert.equal(await passing.done, false)
  assert.deepEqual(passing.problems, [], 'one that clears by itself is not reported')
  const answeredByReader = observeStartup(({ now }) => now < 20_000 ? question : composer)
  assert.equal(await answeredByReader.done, false)
  assert.deepEqual(answeredByReader.keys, [])
  assert.deepEqual(answeredByReader.problems, [{ stopped: false, text: question.trim() }, { resolved: true }])
  assert.equal(answeredByReader.problemTimes[0], 15_000)
  assert.ok(answeredByReader.problemTimes[1] >= 20_000 && answeredByReader.problemTimes[1] <= 21_000)
  // Captured from an agent that woke on an account at its limit.
  const limited = observeStartup(answered(currentDialog(), `
❯ 💻 Call login() with the tlda MCP server. Then call inbox() to check for a pending task.
  ⎿  You've hit your monthly spend limit · your weekly limit resets 3pm (America/New_York)

  What do you want to do?
❯ 1. Stop and wait for limit to reset
  2. Upgrade your plan

  Enter to confirm · Esc to cancel
`))
  assert.equal(await limited.done, false)
  assert.deepEqual(limited.problems, [], 'an agent already running at its usage limit has started')
})
