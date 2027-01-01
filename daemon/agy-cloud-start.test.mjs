import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
const emptyComposer = 'remote workspace\r\n> \r\n? for shortcuts\r\n'
const nativeEmptyComposer = `${emptyComposer}\r\x1b[2A\x1b[2C\x1b[?25h`
const freshComposerTail = '\r\x1b[m\x1b[2A\x1b[2C\x1b[?25h' +
  '\x1b[?25l\r\n\n\x1b[90m? for shortcuts\x1b[m\x1b[2A\x1b[13D\x1b[?25h'
const nativeDraftEcho = prompt => `\x1b[?25l${prompt}\x1b[?25h`
const projectHelp = (project = projectId, thread) => `Version 1.6.1\r\nRemote project: CLI Project (test) (${project})\r\n` +
  (thread ? `Conversation: ${thread}\r\n` : '')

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
  for (const account of ['author.one@gmail.com', 'author..one', 'Author.One', null]) {
    assert.deepEqual(await start({ projectId, workspaceId, account }), { state: 'refused', reason: 'invalid-launch-request' })
  }
  for (const retry of [{ onlyIfIdle: true }, { conversationId, onlyIfIdle: false }, { conversationId, onlyIfIdle: 'true' }]) {
    assert.deepEqual(await start({ projectId, workspaceId, ...retry }), { state: 'refused', reason: 'invalid-launch-request' })
  }
  assert.equal((await release({ projectId, workspaceId })).state, 'refused')
  assert.equal(launches, 0)
})

function recordLaunch(t, {
  statusId = conversationId,
  footer = resumeFooter(conversationId),
  states = ['working', 'idle'],
  exitCode = 0,
  executable = 'agy',
  initial = emptyComposer,
  help = thread => [projectHelp(projectId, thread)],
  composerRedraw = emptyComposer,
  pasteRedraw = prompt => [`> ${prompt}\r\n`],
  exitAfterRedraw,
  beforePrompt,
  resumeStatus = 'idle',
  afterHelpStatus,
  afterPasteStatus,
  statusDelay = 0,
  beforeSubmitLog,
  afterSubmit,
  onHangup = finish => finish(),
  onDestroy = finish => finish(),
} = {}) {
  const observed = { args: [], writes: [], signal: undefined }
  const spawnClient = (command, args, { cwd, env }) => {
    assert.equal(command, executable)
    observed.executable = command
    observed.args = args
    observed.cwd = cwd
    observed.env = env
    observed.settings = JSON.parse(args[args.indexOf('--settings') + 1])
    if (args.includes('--log-file')) {
      observed.logFile = args[args.indexOf('--log-file') + 1]
      if (beforeSubmitLog) writeFileSync(observed.logFile, beforeSubmitLog)
    }
    const { statusLine } = observed.settings
    const thread = args.find(arg => arg.startsWith('--conversation='))?.slice('--conversation='.length)
    const recordStatus = (id, state) => {
      const confirmationPending = state === 'waiting'
      execFileSync('/bin/sh', ['-c', statusLine.command], {
        input: JSON.stringify({ conversation_id: id, agent_state: confirmationPending ? 'idle' : state,
          pending_input_count: 0, tool_confirmation_pending: confirmationPending }),
      })
    }
    if (beforePrompt) recordStatus(beforePrompt.id, beforePrompt.state)
    if (thread && resumeStatus) recordStatus(thread, resumeStatus)
    let data, exit, statusTimer, redrawTimer
    const redraw = (stage, chunks) => {
      for (const chunk of chunks) data(chunk)
      if (exitAfterRedraw === stage) redrawTimer = setTimeout(() => exit({ exitCode: 0, signal: 0 }), 750)
    }
    return {
      onData(handler) {
        data = handler
        queueMicrotask(() => redraw('startup', [initial]))
      },
      onExit: handler => { exit = handler },
      write(input) {
        observed.writes.push(input)
        if (input === '/help\r') {
          redraw('help', help(thread))
          if (afterHelpStatus) recordStatus(thread, afterHelpStatus)
        } else if (input === '\x1b') {
          redraw('composer', [composerRedraw])
        } else if (input === '\r') {
          if (afterSubmit) return afterSubmit(observed.logFile, exit)
          const record = () => { for (const state of states) recordStatus(statusId, state) }
          if (statusDelay) statusTimer = setTimeout(record, statusDelay)
          else record()
        } else {
          assert.match(input, /^\x1b\[200~[^\r\n]+\x1b\[201~$/)
          observed.prompt = input.slice(6, -6)
          redraw('paste', pasteRedraw(observed.prompt))
          if (afterPasteStatus) recordStatus(thread, afterPasteStatus)
        }
      },
      kill(signal) {
        clearTimeout(redrawTimer)
        observed.signal = signal
        onHangup(() => {
          data(`\x1b[36m${footer}\x1b[0m\r\n`)
          exit({ exitCode, signal: 0 })
        })
      },
      destroy() {
        clearTimeout(statusTimer)
        clearTimeout(redrawTimer)
        onDestroy(() => exit({ exitCode: 0, signal: 0 }))
      },
    }
  }
  const options = { envName: 'testing', configDir: configDirectory(t), spawnClient }
  return { observed, options }
}

function statusCli(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-status-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const executable = join(dir, 'agy')
  const observed = join(dir, 'observed.jsonl')
  const status = join(dir, 'status.json')
  writeFileSync(observed, '')
  writeFileSync(executable, `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs')
// macOS can inject its own text encoding, outside of the launcher's environment.
const { __CF_USER_TEXT_ENCODING, ...env } = process.env
appendFileSync(${JSON.stringify(observed)}, JSON.stringify({
  executable: __filename, args: process.argv.slice(2), cwd: process.cwd(), env,
}) + '\\n')
const status = JSON.parse(readFileSync(${JSON.stringify(status)}, 'utf8'))
process.stdout.write(status.stdout)
process.stderr.write(status.stderr)
process.exitCode = status.exitCode
`, { mode: 0o700 })
  return {
    executable,
    env: { PATH: dir, LANG: 'C', TLDA_TEST_UNUSED: 'filtered' },
    calls: () => readFileSync(observed, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    respond(stdout, { stderr = '', exitCode = 0 } = {}) {
      writeFileSync(status, JSON.stringify({ stdout, stderr, exitCode }))
    },
  }
}

test('named start and resume verify the same executable, cwd and environment just before spawning', async t => {
  const cli = statusCli(t)
  const { options, observed } = recordLaunch(t, { executable: cli.executable })
  const replies = []
  const rpc = createMachineRpc({ sendMsg: result => replies.push(result) })
  const spawnClient = (...args) => {
    assert.equal(cli.calls().length, replies.length + 1)
    return options.spawnClient(...args)
  }
  rpc.register(agyCloudStartHandlers({ ...options, env: cli.env, spawnClient }))
  const request = { type: 'rpc', op: 'agy-cloud-start', projectId, workspaceId, account: 'author.one' }
  cli.respond('Signed in as AUTHORONE@GMAIL.COM (Google OAuth).\n')
  await rpc.handleRpc({ ...request, id: 'new' })
  const success = { state: 'started', projectId, conversationId, verified: true, account: request.account }
  assert.deepEqual(replies[0].result, success)
  const probe = {
    executable: observed.executable, args: ['login', '--status'], cwd: observed.cwd, env: observed.env,
  }
  assert.deepEqual(cli.calls()[0], probe)
  assert.equal(observed.env.TLDA_TEST_UNUSED, undefined)
  assert.equal(observed.settings.useG1Credits, false)
  assert.equal(observed.args.includes(`--project=${projectId}`), true)
  assert.equal(observed.args.some(arg => arg.includes(request.account)), false)
  assert.equal(observed.args.includes('--prompt-interactive'), false)

  cli.respond('Signed in as other.author@gmail.com (Google OAuth).\n')
  await rpc.handleRpc({ ...request, id: 'wrong-account', conversationId })
  assert.deepEqual(replies[1].result, { state: 'refused', reason: 'account-mismatch' })
  assert.equal(observed.args.includes(`--conversation=${conversationId}`), false)

  cli.respond('Signed in as a.u.thorone@gmail.com (Google OAuth).\n')
  await rpc.handleRpc({ ...request, id: 'resume', conversationId })
  assert.deepEqual(replies[2].result, success)
  assert.equal(observed.args.includes(`--conversation=${conversationId}`), true)
  assert.ok(observed.prompt.startsWith(`Run \`TLDA_AGY_WORKSPACE_ID=${workspaceId} tlda-fleet call login\`. If login fails, stop.`))
  assert.match(observed.prompt, /tlda-fleet call inbox` once now, between steps and before ending/)
  assert.match(observed.prompt, /Read updated task briefs/)
  assert.match(observed.prompt, /Reply with the chat ID or task and append time, and what changed/)
  assert.deepEqual(cli.calls(), [probe, probe, probe])
})

test('a named approval requires the exact account and project on every start and resume', async t => {
  const cli = statusCli(t)
  const otherWorkspace = '47b411b0-cea0-4faa-9e0b-c48372ad2054'
  const otherConversation = '47b411b0-cea0-4faa-9e0b-c48372ad2055'
  const first = recordLaunch(t, { executable: cli.executable })
  const second = recordLaunch(t, { executable: cli.executable, statusId: otherConversation,
    footer: resumeFooter(otherConversation), help: thread => [projectHelp(otherId, thread)] })
  writeFileSync(projectFile(first.options.configDir), `author.one=${projectId}\r\nother.author=${otherId}\r\n`)
  let launches = 0
  const start = agyCloudStartHandlers({ ...first.options, env: cli.env, spawnClient: (command, args, options) => {
    launches++
    const launch = args.includes(`--project=${otherId}`) ? second : first
    return launch.options.spawnClient(command, args, options)
  } })['agy-cloud-start']

  for (const saved of [undefined, conversationId]) {
    for (const account of [undefined, 'other.author', 'authorone', 'unlisted']) {
      assert.deepEqual(await start({ projectId, workspaceId, conversationId: saved, account }),
        { state: 'refused', reason: 'project-not-approved' })
    }
  }
  assert.deepEqual(cli.calls(), [])
  assert.equal(launches, 0)

  for (const route of [
    { account: 'author.one', project: projectId, workspace: workspaceId, conversation: conversationId, launch: first },
    { account: 'other.author', project: otherId, workspace: otherWorkspace, conversation: otherConversation, launch: second },
  ]) {
    cli.respond(`Signed in as ${route.account.replaceAll('.', '')}@gmail.com (Google OAuth).\n`)
    for (const saved of [undefined, route.conversation]) {
      assert.deepEqual(await start({ projectId: route.project, workspaceId: route.workspace, conversationId: saved, account: route.account }),
        { state: 'started', projectId: route.project, conversationId: route.conversation, verified: true, account: route.account })
      assert.equal(route.launch.observed.args.includes(`--project=${route.project}`), true)
      assert.equal(route.launch.observed.args.includes(`--conversation=${route.conversation}`), saved !== undefined)
    }
  }
  // The second login still cannot use the first approved route.
  assert.deepEqual(await start({ projectId, workspaceId, conversationId, account: 'author.one' }),
    { state: 'refused', reason: 'account-mismatch' })
  assert.equal(launches, 4)
  assert.deepEqual(cli.calls().map(call => call.args), Array.from({ length: 5 }, () => ['login', '--status']))
})

test('unverified account status refuses before spawning and keeps diagnostics private', async t => {
  const cli = statusCli(t)
  const warnings = []
  let launches = 0
  const start = agyCloudStartHandlers({ envName: 'testing', configDir: configDirectory(t), env: cli.env,
    spawnClient() { launches++ }, log: { warn: message => warnings.push(message) } })['agy-cloud-start']
  const signedOut = "Error: not signed in; run 'agy login' to sign in\n"
  const cases = [
    { stdout: '', stderr: signedOut, exitCode: 1, reason: 'account-signed-out' },
    { stdout: '', stderr: signedOut, exitCode: 0, reason: 'account-unverified' },
    { stdout: 'Unexpected status output\n', stderr: signedOut, exitCode: 1, reason: 'account-unverified' },
    { stdout: 'Signed in as author.one@example.invalid (Google OAuth).\n', reason: 'account-mismatch' },
    { stdout: 'Signed in as author.one@googlemail.com (Google OAuth).\n', reason: 'account-mismatch' },
    { stdout: 'Signed in as author..one@gmail.com (Google OAuth).\n', reason: 'account-unverified' },
    { stdout: 'Signed in as author.one@gmail.com (Google OAuth).\nAdditional output\n', reason: 'account-unverified' },
    { stdout: 'Signed in as author.one@gmail.com (Google OAuth).\n', exitCode: 1, reason: 'account-unverified' },
    { stdout: '', stderr: 'status probe failed', exitCode: 1, reason: 'account-unverified' },
    { stdout: '', exitCode: 0, reason: 'account-unverified' },
  ]
  for (const { stdout, stderr, exitCode, reason } of cases) {
    cli.respond(stdout, { stderr, exitCode })
    assert.deepEqual(await start({ projectId, workspaceId, account: 'author.one' }), { state: 'refused', reason })
    const warning = warnings.at(-1)
    const evidence = JSON.parse(warning.slice('[agy-cloud-start] '.length))
    assert.equal(evidence.stage, 'account')
    assert.equal(evidence.cause, 'login-status')
    assert.equal(evidence.reason, reason)
    assert.equal(evidence.accountProbe.exitCode, exitCode ?? 0)
    assert.equal(evidence.accountProbe.stdoutChars, stdout.length)
    assert.equal(evidence.accountProbe.stderrChars, stderr?.length ?? 0)
    assert.doesNotMatch(warning, /author\.one|Unexpected status output|not signed in/)
  }
  assert.equal(cli.calls().length, cases.length)
  assert.equal(warnings.length, cases.length)
  assert.equal(launches, 0)
})

test('a fresh project verification failure records which terminal step failed without raw output', async t => {
  const privateTitle = 'private provider project title'
  const cases = [
    { initial: `remote workspace\r\n${privateTitle}`, exitAfterRedraw: 'startup', stage: 'startup',
      writes: [], cause: 'client-exited', helpHeaders: 0, projectFields: 0, version: null },
    { help: () => [`Version: 1.6.6\r\nRemote project: ${privateTitle} (${projectId})\r\n`],
      exitAfterRedraw: 'help', stage: 'help', writes: ['/help\r'], cause: 'client-exited',
      helpHeaders: 0, projectFields: 1, version: null },
    { help: () => [`Version 1.6.6\r\nRemote project: ${privateTitle}\r\n`],
      stage: 'help', writes: ['/help\r'], cause: 'help-identity', helpHeaders: 1, projectFields: 1, version: '1.6.6' },
  ]
  for (const { stage, writes, cause, helpHeaders, projectFields, version, ...fixture } of cases) {
    const { options, observed } = recordLaunch(t, fixture)
    const warnings = []
    const start = agyCloudStartHandlers({ ...options, log: { warn: message => warnings.push(message) } })['agy-cloud-start']
    assert.deepEqual(await start({ projectId, workspaceId, operation_id: otherId }),
      { state: 'unknown', reason: 'provider-project-unverified' })
    assert.deepEqual(observed.writes, writes)
    assert.equal(warnings.length, 1)
    assert.ok(warnings[0].startsWith('[agy-cloud-start] '))
    const evidence = JSON.parse(warnings[0].slice('[agy-cloud-start] '.length))
    assert.equal(evidence.operationId, otherId)
    assert.equal(evidence.stage, stage)
    assert.equal(evidence.cause, cause)
    assert.equal(evidence.terminal.helpHeaders, helpHeaders)
    assert.equal(evidence.terminal.projectFields, projectFields)
    assert.equal(evidence.terminal.version, version)
    assert.ok(!warnings[0].includes(privateTitle) && !warnings[0].includes(projectId))
  }
})

test('legacy requests skip the account probe and keep their original reply', async t => {
  const cli = statusCli(t)
  const { options } = recordLaunch(t)
  const start = agyCloudStartHandlers({ ...options, env: cli.env })['agy-cloud-start']
  assert.deepEqual(await start({ projectId, workspaceId }), { state: 'started', projectId, conversationId, verified: true })
  assert.deepEqual(cli.calls(), [])
})

test('project readback fails closed for missing, ambiguous, stale or mismatched output', async t => {
  for (const { initial, help, thread, reason } of [
    { help: () => ['Version 1.6.1\r\nRemote project: display name only\r\n'], reason: 'provider-project-unverified' },
    { help: () => [projectHelp(), `Remote project: ${otherId}\r\n`], reason: 'provider-project-unverified' },
    { help: () => [projectHelp(), projectHelp()], reason: 'provider-project-unverified' },
    { initial: projectHelp() + emptyComposer, help: () => ['Version 1.6.1\r\n'], reason: 'provider-project-unverified' },
    { help: () => [`Remote project: ${projectId}\r\n`, 'Version 1.6.1\r\n'], reason: 'provider-project-unverified' },
    { help: () => [projectHelp(otherId)], reason: 'provider-project-mismatch' },
    { help: () => [projectHelp(otherId, conversationId)], thread: conversationId, reason: 'provider-project-mismatch' },
    { help: () => [projectHelp(projectId, otherId)], thread: conversationId, reason: 'provider-conversation-mismatch' },
  ]) {
    const { options, observed } = recordLaunch(t, { initial, help })
    const start = agyCloudStartHandlers(options)['agy-cloud-start']
    assert.deepEqual(await start({ projectId, workspaceId, conversationId: thread }), { state: 'unknown', reason })
    assert.deepEqual(observed.writes, ['/help\r'])
    assert.equal(observed.signal, undefined)
  }
})

test('a verified account still cannot submit a resume in a different provider project', async t => {
  const cli = statusCli(t)
  cli.respond('Signed in as author.one@gmail.com (Google OAuth).\n')
  const { options, observed } = recordLaunch(t, { executable: cli.executable, help: thread => [projectHelp(otherId, thread)] })
  const start = agyCloudStartHandlers({ ...options, env: cli.env })['agy-cloud-start']
  assert.deepEqual(await start({ projectId, workspaceId, conversationId, account: 'author.one' }),
    { state: 'unknown', reason: 'provider-project-mismatch' })
  assert.equal(cli.calls().length, 1)
  assert.deepEqual(observed.writes, ['/help\r'])
})

test('split help output completes the project check before kickoff, ignoring status recorded before submission', async t => {
  const { options, observed } = recordLaunch(t, {
    help: thread => projectHelp(projectId, thread).match(/.{1,11}|\r\n/g),
    beforePrompt: { id: otherId, state: 'working' },
    statusDelay: 150,
  })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  assert.deepEqual(await start({ projectId, workspaceId, conversationId }),
    { state: 'started', projectId, conversationId, verified: true })
  assert.deepEqual(observed.writes, ['/help\r', '\x1b', `\x1b[200~${observed.prompt}\x1b[201~`, '\r'])
})

test('AGY 1.6.3 confirms the full production draft in split native echo and status frames', async t => {
  let savedPrompt
  for (const thread of [undefined, conversationId]) {
    const { options, observed } = recordLaunch(t, {
      composerRedraw: thread ? nativeEmptyComposer : emptyComposer + freshComposerTail,
      pasteRedraw: prompt => thread
        ? [`\x1b[?25l${prompt}\n\n\x1b[209C\x1b[1K \x1b[94mr\x1b[m\x1b[2A\x1b[211D\x1b[?25h`]
        : ['\x1b[?25', `l${prompt.slice(0, 128)}`, `${prompt.slice(128)}\x1b[?25`, 'h', '\x1b[?25l\n', '\nstatus\x1b[?25h'],
    })
    const start = agyCloudStartHandlers(options)['agy-cloud-start']
    assert.deepEqual(await start({ projectId, workspaceId, conversationId: thread }),
      { state: 'started', projectId, conversationId, verified: true })
    assert.ok(observed.prompt.length < 400, 'the draft stays on one line of the 512-column terminal')
    assert.deepEqual(observed.writes, ['/help\r', '\x1b', `\x1b[200~${observed.prompt}\x1b[201~`, '\r'])
    savedPrompt = observed.prompt
  }

  const { options, observed } = recordLaunch(t, {
    composerRedraw: `${nativeDraftEcho(savedPrompt)}\r\n${nativeEmptyComposer}`,
    pasteRedraw: () => [], exitAfterRedraw: 'paste',
  })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  assert.deepEqual(await start({ projectId, workspaceId, conversationId }),
    { state: 'unknown', reason: 'provider-turn-unconfirmed' })
  assert.equal(observed.prompt, savedPrompt)
  assert.deepEqual(observed.writes, ['/help\r', '\x1b', `\x1b[200~${savedPrompt}\x1b[201~`])
})

test('an unanchored or altered native draft never submits', async t => {
  const { options, observed } = recordLaunch(t, {
    composerRedraw: `remote workspace\r\n? for shortcuts${freshComposerTail}`,
    exitAfterRedraw: 'composer',
  })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  assert.deepEqual(await start({ projectId, workspaceId, conversationId }),
    { state: 'unknown', reason: 'provider-turn-unconfirmed' })
  assert.deepEqual(observed.writes, ['/help\r', '\x1b'])

  for (const [label, composerRedraw, pasteRedraw] of [
    ['extra bytes before frame', nativeEmptyComposer, prompt => ['stale\n', nativeDraftEcho(prompt)]],
    ['draft prefix', nativeEmptyComposer, prompt => [nativeDraftEcho(`x${prompt}`)]],
    ['draft suffix', nativeEmptyComposer, prompt => [nativeDraftEcho(`${prompt}x`)]],
    ['extra bytes after frame', nativeEmptyComposer, prompt => [nativeDraftEcho(prompt), 'x']],
    ['partial frame', nativeEmptyComposer, prompt => [nativeDraftEcho(prompt).slice(0, -1)]],
    ['incomplete status', nativeEmptyComposer, prompt => [nativeDraftEcho(prompt), '\x1b[?25l\n\nstatus']],
    ['newer altered draft', nativeEmptyComposer, prompt => [nativeDraftEcho(prompt), `\x1b[?25l\n\nstatus\r\n> ${prompt}x\r\n\x1b[?25h`]],
  ]) {
    const { options, observed } = recordLaunch(t, { composerRedraw, pasteRedraw, exitAfterRedraw: 'paste' })
    const start = agyCloudStartHandlers(options)['agy-cloud-start']
    assert.deepEqual(await start({ projectId, workspaceId, conversationId }),
      { state: 'unknown', reason: 'provider-turn-unconfirmed' }, label)
    assert.deepEqual(observed.writes, ['/help\r', '\x1b', `\x1b[200~${observed.prompt}\x1b[201~`], label)
  }
})

test('a fixed first turn sets the reservation and returns the native resume ID even when local status differs', async t => {
  const { options, observed } = recordLaunch(t, { statusId: otherId })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  const launched = start({ projectId, workspaceId })
  assert.deepEqual(await start({ projectId, workspaceId }), { state: 'refused', reason: 'workspace-start-in-progress' })
  assert.deepEqual(await launched, { state: 'started', projectId, conversationId, verified: true })
  const { args, cwd, settings, signal, prompt } = observed
  assert.equal(args.includes(`--project=${projectId}`), true)
  assert.equal(args.some(arg => arg.startsWith('--conversation=')), false)
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon')
  assert.equal(args[args.indexOf('--effort') + 1], 'low')
  assert.equal(settings.useG1Credits, false)
  assert.deepEqual(settings.trustedWorkspaces, [realpathSync(cwd)])
  assert.match(prompt, new RegExp(`TLDA_AGY_WORKSPACE_ID=${workspaceId} tlda-fleet call login`))
  assert.match(prompt, /then end your turn/)
  assert.doesNotMatch(prompt, /tlda-fleet call inbox|assigned work/)
  assert.equal(signal, 'SIGHUP')
})

const dailyLimit = "E1231 20:20:26.122015     877 input_loop.go:2403] SendUserMessage failed: resource_exhausted: You've used today's allowance of remote agent environment time, so a new environment can't start right now. Your conversations are saved, and the allowance resets at midnight Pacific Time.\n"

test('the daily limit belongs only to the submitting client, even on clean exit', async t => {
  const rejected = recordLaunch(t, { afterSubmit(file, exit) {
    if (file) appendFileSync(file, dailyLimit)
    exit({ exitCode: 0, signal: 0 })
  } })
  const other = recordLaunch(t, { beforeSubmitLog: dailyLimit, afterSubmit(file, exit) {
    if (file) appendFileSync(file, [
      dailyLimit.replace('input_loop.go', 'warmup.go'), 'quoted ' + dailyLimit,
      dailyLimit.replace('SendUserMessage failed:', 'HandleUserInput called with text:'),
      dailyLimit.replace('remote agent environment time', 'model time'), '429 resource_exhausted\n',
    ].join(''))
    exit({ exitCode: 0, signal: 0 })
  } })
  const start = agyCloudStartHandlers({ ...rejected.options,
    spawnClient: (command, args, opts) => (args.some(arg => arg.startsWith('--conversation=')) ? other : rejected)
      .options.spawnClient(command, args, opts) })['agy-cloud-start']
  const [denied, uncertain] = await Promise.all([start({ projectId, workspaceId }), start({ projectId, workspaceId: otherId, conversationId })])
  assert.equal(denied.reason, 'daily-limit')
  assert.deepEqual(denied, { state: 'refused', reason: 'daily-limit', refusedAt: new Date(denied.refusedAt).toISOString() })
  assert.deepEqual(uncertain, { state: 'unknown', reason: 'provider-exited-before-confirmation' })
  assert.notEqual(other.observed.logFile, rejected.observed.logFile)
  for (const { observed } of [rejected, other]) {
    assert.ok(observed.args.includes('--no-server'))
    assert.equal(existsSync(observed.logFile), false)
  }
})

test('a split daily limit stops the client without waiting for it to exit or log in', async t => {
  let closed = false, timeout
  const { options } = recordLaunch(t, {
    afterSubmit(file, exit) {
      writeFileSync(file, dailyLimit.slice(0, 80))
      setTimeout(() => appendFileSync(file, dailyLimit.slice(80)), 50)
      timeout = setTimeout(() => exit({ exitCode: 0, signal: 0 }), 5000)
    },
    onDestroy(finish) { clearTimeout(timeout); closed = true; finish() },
  })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  assert.equal((await start({ projectId, workspaceId })).reason, 'daily-limit')
  assert.equal(closed, true)
})

test('a resume checks for the exact refusal through detach even with a valid footer', async t => {
  const { options, observed } = recordLaunch(t, { onHangup(finish) {
    if (observed.logFile) appendFileSync(observed.logFile, dailyLimit)
    finish()
  } })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  const result = await start({ projectId, workspaceId, conversationId })
  assert.equal(result.state, 'refused')
  assert.equal(result.reason, 'daily-limit')
})

test('a first turn may run past four minutes, a resume may not, and neither waits forever', async t => {
  const realNow = Date.now
  let skipped = 0
  t.mock.method(Date, 'now', () => realNow() + skipped)
  // The turn is still running when the clock jumps, and ends shortly after.
  const launch = async (minutes, thread) => {
    skipped = 0
    const { options, observed } = recordLaunch(t, { states: thread ? ['waiting', 'working'] : ['working', 'idle'], statusDelay: 900 })
    const start = agyCloudStartHandlers(options)['agy-cloud-start']
    const result = start({ projectId, workspaceId, conversationId: thread })
    while (observed.writes.at(-1) !== '\r') await new Promise(resolve => setTimeout(resolve, 20))
    skipped = minutes * 60_000
    return result
  }
  assert.deepEqual(await launch(9), { state: 'started', projectId, conversationId, verified: true })
  assert.deepEqual(await launch(10), { state: 'unknown', reason: 'provider-turn-unconfirmed' })
  assert.deepEqual(await launch(4, conversationId), { state: 'unknown', reason: 'provider-turn-unconfirmed' })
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
  assert.ok(observed.prompt.includes(`TLDA_AGY_WORKSPACE_ID=${workspaceId} tlda-fleet call login`))
})

test('same-workspace overlap refuses a second turn during and after the first resume RPC', { timeout: 60_000 }, async t => {
  const busyHangup = Promise.withResolvers()
  const warnings = []
  const first = recordLaunch(t, { states: ['working'] })
  const stillWorking = recordLaunch(t, { resumeStatus: 'working', onHangup: busyHangup.resolve })
  const nowIdle = recordLaunch(t, { states: ['working'] })
  const attachments = [first, stillWorking, nowIdle]
  const start = agyCloudStartHandlers({ ...first.options,
    spawnClient: (...args) => attachments.shift().options.spawnClient(...args),
    log: { warn: message => warnings.push(message) },
  })['agy-cloud-start']
  const request = { projectId, workspaceId, conversationId }
  const retry = { ...request, onlyIfIdle: true }
  const pending = start(request)
  const overlapping = { state: 'refused', reason: 'workspace-start-in-progress' }
  assert.deepEqual(await start(retry), overlapping)
  assert.deepEqual(await pending, { state: 'started', projectId, conversationId, verified: true })
  assert.equal(first.observed.signal, 'SIGHUP')
  assert.equal(first.observed.writes.filter(input => input === '\r').length, 1)
  assert.equal(attachments.length, 2)

  const refused = start(retry)
  const finish = await busyHangup.promise
  assert.deepEqual(await start(retry), overlapping)
  assert.equal(attachments.length, 1)
  assert.deepEqual(stillWorking.observed.writes, [])
  assert.equal(warnings.length, 0)
  finish()
  assert.deepEqual(await refused, { state: 'refused', reason: 'conversation-busy', conversationId, providerState: 'working' })
  assert.equal(warnings.length, 1)
  const evidence = JSON.parse(warnings[0].slice('[agy-cloud-start] '.length))
  assert.equal(evidence.cause, 'busy-status')
  assert.equal(evidence.onlyIfIdle, true)
  assert.equal(evidence.providerState, 'working')
  assert.equal(evidence.inputWrites, 0)
  assert.equal(evidence.footerMatches, true)
  assert.deepEqual(evidence.exit, { exitCode: 0, signal: 0 })
  assert.ok(!warnings[0].includes(conversationId))

  assert.deepEqual(await start(retry), { state: 'started', projectId, conversationId, verified: true })
  assert.equal(nowIdle.observed.writes.filter(input => input === '\r').length, 1)
  assert.equal(attachments.length, 0)
})

test('busy after /help has submitted no prompt and only verified work is a presence signal', async t => {
  const busy = { state: 'refused', reason: 'conversation-busy' }
  const unverified = { state: 'unknown', reason: 'provider-release-unverified' }
  for (const [input, expected] of [
    [{ afterHelpStatus: 'working' }, { ...busy, conversationId, providerState: 'working' }],
    [{ afterHelpStatus: 'tool_use' }, { ...busy, conversationId, providerState: 'tool_use' }],
    [{ afterHelpStatus: 'waiting' }, busy],
    [{ afterHelpStatus: 'working', footer: resumeFooter(otherId) }, unverified],
    [{ afterHelpStatus: 'working', exitCode: 1 }, unverified],
  ]) {
    const { options, observed } = recordLaunch(t, { resumeStatus: null, ...input })
    const warnings = []
    const start = agyCloudStartHandlers({ ...options, log: { warn: line => warnings.push(line) } })['agy-cloud-start']
    assert.deepEqual(await start({ projectId, workspaceId, conversationId }), expected)
    assert.deepEqual(observed.writes, ['/help\r'])
    const evidence = JSON.parse(warnings[0].slice('[agy-cloud-start] '.length))
    assert.equal(evidence.reason, expected.reason)
    assert.equal(evidence.stage, 'help')
    assert.equal(evidence.inputWrites, 1)
    assert.ok(!warnings[0].includes(conversationId))
  }
})

test('a resume cannot send without a matching idle status or after a newer blocked status', async t => {
  for (const beforePrompt of [undefined, { id: otherId, state: 'idle' }]) {
    const { options, observed } = recordLaunch(t, { beforePrompt, resumeStatus: null, exitAfterRedraw: 'help' })
    const start = agyCloudStartHandlers(options)['agy-cloud-start']
    assert.deepEqual(await start({ projectId, workspaceId, conversationId }),
      { state: 'unknown', reason: 'provider-turn-unconfirmed' })
    assert.deepEqual(observed.writes, ['/help\r'])
  }

  const { options, observed } = recordLaunch(t, { afterPasteStatus: 'waiting' })
  const start = agyCloudStartHandlers(options)['agy-cloud-start']
  assert.deepEqual(await start({ projectId, workspaceId, conversationId, onlyIfIdle: true }),
    { state: 'unknown', reason: 'provider-turn-unconfirmed' })
  assert.deepEqual(observed.writes, ['/help\r', '\x1b', `\x1b[200~${observed.prompt}\x1b[201~`])
  assert.equal(observed.signal, 'SIGHUP')
})

test('an idle-only resume sends no terminal input without matching idle evidence', { timeout: 60_000 }, async t => {
  const request = { projectId, workspaceId, conversationId, onlyIfIdle: true }
  for (const beforePrompt of [undefined, { id: otherId, state: 'idle' }]) {
    const { options, observed } = recordLaunch(t, { beforePrompt, resumeStatus: null, exitAfterRedraw: 'startup' })
    const start = agyCloudStartHandlers(options)['agy-cloud-start']
    assert.deepEqual(await start(request), { state: 'unknown', reason: 'provider-turn-unconfirmed' })
    assert.deepEqual(observed.writes, [])
  }
  for (const footer of [resumeFooter(conversationId), resumeFooter(otherId)]) {
    const { options, observed } = recordLaunch(t, { resumeStatus: 'waiting', footer })
    const start = agyCloudStartHandlers(options)['agy-cloud-start']
    const result = footer === resumeFooter(conversationId)
      ? { state: 'refused', reason: 'conversation-busy' }
      : { state: 'unknown', reason: 'provider-release-unverified' }
    assert.deepEqual(await start(request), result)
    assert.deepEqual(observed.writes, [])
  }
})

test('an unverified detach keeps the workspace locked until the client exits', { timeout: 60_000 }, async t => {
  const lateExit = Promise.withResolvers()
  const now = Date.now
  let elapsed = 0
  t.mock.method(Date, 'now', () => now() + elapsed)
  const busy = recordLaunch(t, {
    resumeStatus: 'working',
    onHangup: () => { elapsed = 6_000 },
    onDestroy: lateExit.resolve,
  })
  const idle = recordLaunch(t, { states: ['working'] })
  const attachments = [busy, idle]
  const start = agyCloudStartHandlers({ ...busy.options,
    spawnClient: (...args) => attachments.shift().options.spawnClient(...args),
  })['agy-cloud-start']
  const request = { projectId, workspaceId, conversationId, onlyIfIdle: true }
  assert.deepEqual(await start(request), { state: 'unknown', reason: 'provider-release-unverified' })
  assert.deepEqual(busy.observed.writes, [])
  assert.deepEqual(await start(request), { state: 'refused', reason: 'workspace-start-in-progress' })
  assert.equal(attachments.length, 1)
  const finish = await lateExit.promise
  finish()
  assert.deepEqual(await start(request), { state: 'started', projectId, conversationId, verified: true })
  assert.equal(idle.observed.writes.filter(input => input === '\r').length, 1)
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
    fleet_operation: { sender: 'fleet:requester' }, projectId, workspaceId, conversationId, onlyIfIdle: true }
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
  let setupAttempted = false, released = false
  rpc.register(agyCloudStartHandlers({ envName: 'testing', configDir, spawnClient() { throw nativeError } }))
  await rpc.handleRpc({ ...request, id: 'pre-spawn' })
  assert.deepEqual(replies[0].result, { state: 'refused', reason: 'client-spawn-failed' })

  rpc.register(agyCloudStartHandlers({ envName: 'testing', configDir, spawnClient() {
    let exit
    return {
      onExit(handler) { exit = handler },
      onData() {
        setupAttempted = true
        throw nativeError
      },
      destroy() {
        released = true
        exit({ exitCode: 0, signal: 0 })
      },
    }
  } }))
  await rpc.handleRpc({ ...request, id: 'with-client' })
  assert.deepEqual(replies[1].result, { state: 'unknown', reason: 'launcher-failed' })
  assert.equal(setupAttempted, true)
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

test('malformed or oversized named approvals disable the entire launcher without exposing entries', async t => {
  const configDir = configDirectory(t)
  const cli = statusCli(t)
  const entry = `author.one=${projectId}`
  const warnings = []
  let launches = 0
  const options = { envName: 'testing', configDir, env: cli.env, log: { warn: warning => warnings.push(warning) },
    spawnClient() { launches++ } }
  for (const content of [
    '', `${entry}\n\n`, `${entry}\n${projectId}`, `${projectId}\n${entry}`,
    `${entry}\nauthor.one=${otherId}`, `${entry}\nauthorone=${otherId}`, `${entry}\nother.author=${projectId}`,
    `${entry}\nother.author=${otherId.toUpperCase()}`, `${entry}\nother.author@domain.invalid=${otherId}`,
    `${entry}\n other.author=${otherId}`, `${entry}\nother.author=${otherId}=`, `${entry}\nother.author=${otherId} `,
    `${entry}\n${'a'.repeat(4096)}=${otherId}`,
  ]) {
    writeFileSync(projectFile(configDir), content)
    const start = agyCloudStartHandlers(options)['agy-cloud-start']
    assert.deepEqual(await start({ projectId, workspaceId, account: 'author.one' }),
      { state: 'refused', reason: 'launcher-disabled' })
    assert.match(warnings.at(-1), /must contain one lowercase project UUID or distinct account=UUID lines|exceeds the 4096-byte project approval limit/)
    assert.doesNotMatch(warnings.at(-1), /author\.one|other\.author|47b411b0/)
  }
  assert.equal(launches, 0)
  assert.deepEqual(cli.calls(), [])
})
