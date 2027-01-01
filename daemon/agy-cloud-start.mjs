import { execFile } from 'node:child_process'
import { accessSync, appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify, stripVTControlCharacters } from 'node:util'
import { isAgyCloudSessionId } from '../shared/cloud-session-identity.mjs'
import { AGY_CLOUD_MODELS, isAgyAccount } from '../shared/agy-cloud-model.mjs'

const allowedFields = new Set(['projectId', 'workspaceId', 'conversationId', 'model', 'account', 'onlyIfIdle'])
const activeStates = new Set(['working', 'tool_use'])
// The client is released when the submitted turn is confirmed. A new launch
// must boot its workspace and finish its first turn, a resume only has to be
// seen working. The server waits longer than this for the answer.
const LAUNCH_LIMIT_MS = 600_000
const RESUME_LIMIT_MS = 240_000
const execFileAsync = promisify(execFile)
const canonicalUuid = value => isAgyCloudSessionId(value) && value === value.toLowerCase()
const gmailHandle = account => account.replaceAll('.', '')
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
const refused = reason => ({ state: 'refused', reason })
const unknown = reason => ({ state: 'unknown', reason })
const dailyLimit = /^E\d{4} \d\d:\d\d:\d\d\.\d+[ \t]+\d+ input_loop\.go:\d+\] SendUserMessage failed: resource_exhausted: You've used today's allowance of remote agent environment time, so a new environment can't start right now\. Your conversations are saved, and the allowance resets at midnight Pacific Time\.\r?$/m
const root = fileURLToPath(new URL('../', import.meta.url))
const helpVersion = /^Version \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/
const promptLine = /^[>❯›⟩](?:[ \t]|$)/u
const hideCursor = '\x1b[?25l'
const showCursor = '\x1b[?25h'

// After a verified empty composer, AGY may redraw just the pasted line.
// The status two rows below can share that frame or arrive in the next one.
function pastedLineMatches(output, prompt) {
  if (!output.startsWith(hideCursor + prompt) || !output.endsWith(showCursor)) return false
  const rest = output.slice(hideCursor.length + prompt.length)
  return rest === showCursor || rest.startsWith('\n\n') || rest.startsWith(showCursor + hideCursor + '\n\n')
}

// AGY invokes the status command locally with JSON on stdin. Persist only
// the provider ID and state used to gate input and detach this client.
function recordStatus(file, input) {
  const { conversation_id: id, agent_state: state, pending_input_count, tool_confirmation_pending } = JSON.parse(input)
  const blocked = pending_input_count || tool_confirmation_pending
  const observedState = !blocked && (state === 'idle' || activeStates.has(state)) ? state : 'waiting'
  const observedId = canonicalUuid(id) ? id : null
  appendFileSync(file, `${JSON.stringify({ id: observedId, state: observedState })}\n`, { mode: 0o600 })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk
  recordStatus(process.argv[2], input)
}

async function readProviderStatus(file) {
  try { return await readFile(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
}

const statusObservations = contents => contents.split('\n').slice(0, -1).map(line => JSON.parse(line))

async function conversationReadyForRelease(file, resuming, offset) {
  const observations = statusObservations((await readProviderStatus(file)).slice(offset))
  const last = observations.at(-1)
  const providerState = last?.state === 'idle' || last?.state === 'waiting' || activeStates.has(last?.state) ? last.state : null
  if (!last?.id) return { id: null, providerState }
  if (resuming && activeStates.has(last.state)) return { id: last.id, providerState }
  const finished = last.state === 'idle' && observations.some(({ id, state }) => id === last.id && activeStates.has(state))
  return { id: finished ? last.id : null, providerState }
}

function nativeResumeIdFromExit(output) {
  const prefix = 'agy --remote-agent --conversation='
  const last = stripVTControlCharacters(output).trim().split(/\r?\n/).at(-1)?.trim()
  const id = last?.startsWith(prefix) ? last.slice(prefix.length) : null
  return canonicalUuid(id) ? id : null
}

function helpProject(lines) {
  const projects = lines.filter(line => line.startsWith('Remote project:'))
  const value = projects.length === 1 ? projects[0].slice('Remote project:'.length).trim() : ''
  const actual = canonicalUuid(value) ? value : / \(([0-9a-f-]{36})\)$/.exec(value)?.[1]
  return { projectFields: projects.length, actual: canonicalUuid(actual) ? actual : null }
}

function helpIdentity(lines, projectId, conversationId) {
  const { actual } = helpProject(lines)
  if (!actual) return { reason: 'provider-project-unverified' }
  if (actual !== projectId) return { reason: 'provider-project-mismatch' }
  const conversations = lines.filter(line => line.startsWith('Conversation:'))
  if (conversationId === undefined ? conversations.length !== 0
    : conversations.length !== 1 || conversations[0].slice('Conversation:'.length).trim() !== conversationId) {
    return { reason: 'provider-conversation-mismatch' }
  }
  return { projectId: actual }
}

function readScreen(output) {
  const screen = stripVTControlCharacters(output)
  const lines = screen.split(/\r?\n/).map(line => line.trim())
  const composerIndex = lines.findLastIndex(line => promptLine.test(line))
  const composer = lines[composerIndex]
  const shortcuts = screen.includes('? for shortcuts')
  const helpIndex = lines.findLastIndex(line => helpVersion.test(line))
  return { lines, composer, shortcuts, helpIndex,
    emptyComposer: shortcuts && composer?.length === 1 && composerIndex > helpIndex,
    remoteWorkspace: screen.includes('remote workspace') }
}

function terminalEvidence(output, projectId) {
  const { lines, composer, shortcuts, emptyComposer, remoteWorkspace, helpIndex } = readScreen(output)
  const { projectFields, actual } = helpProject(lines.slice(helpIndex + 1))
  return { outputChars: output.length, remoteWorkspace, shortcuts, composer: Boolean(composer),
    emptyComposer, version: lines[helpIndex]?.match(/^Version (\d{1,6}\.\d{1,6}\.\d{1,6})(?:[-+]|$)/)?.[1] ?? null,
    versionLabels: lines.filter(line => line.startsWith('Version')).length,
    helpHeaders: lines.filter(line => helpVersion.test(line)).length, projectFields,
    hasProjectId: Boolean(actual), projectMatches: actual === projectId }
}

function readProjectApproval(configDir) {
  const dir = join(configDir, 'secrets')
  const file = join(dir, 'TLDA_AGY_CLOUD_PROJECT_ID_TESTING')
  const uid = process.getuid?.()
  const dirStat = lstatSync(dir, { throwIfNoEntry: false })
  if (!dirStat) return null
  if (!dirStat.isDirectory() || (dirStat.mode & 0o777) !== 0o700 || (uid !== undefined && dirStat.uid !== uid)) {
    throw new Error(`${dir} must be a mode-700 directory owned by the daemon user`)
  }

  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    if (error.code === 'ELOOP') throw new Error(`${file} is a symlink. The launcher requires a regular file.`)
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || (uid !== undefined && stat.uid !== uid)) {
      throw new Error(`${file} must be a mode-600 regular file owned by the daemon user`)
    }
    const maxBytes = 4096
    if (stat.size > maxBytes) throw new Error(`${file} exceeds the ${maxBytes}-byte project approval limit`)
    const buffer = Buffer.alloc(stat.size + 1)
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    if (bytes !== stat.size) throw new Error(`${file} changed while reading project approval`)
    const content = buffer.toString('utf8', 0, bytes).replace(/\r?\n$/, '')
    if (content.length === 36 && canonicalUuid(content)) return { projectId: content }

    const projectsByAccount = new Map()
    const handles = new Set(), projects = new Set()
    for (const line of content.split(/\r?\n/)) {
      const [account, projectId, extra] = line.split('=')
      if (!isAgyAccount(account) || projectId?.length !== 36 || !canonicalUuid(projectId) || extra !== undefined ||
          handles.has(gmailHandle(account)) || projects.has(projectId)) {
        throw new Error(`${file} must contain one lowercase project UUID or distinct account=UUID lines`)
      }
      projectsByAccount.set(account, projectId)
      handles.add(gmailHandle(account))
      projects.add(projectId)
    }
    return { projectsByAccount }
  } finally {
    closeSync(fd)
  }
}

function resolveAgyExecutable(cwd, pathValue = '/usr/bin:/bin') {
  for (const directory of pathValue.split(delimiter)) {
    const candidate = resolve(cwd, directory, 'agy')
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      return realpathSync(candidate)
    } catch { /* continue searching the launcher's PATH */ }
  }
  return null
}

async function agyAccountRefusal(executable, account, options) {
  let stdout, stderr
  try {
    ({ stdout, stderr } = await execFileAsync(executable, ['login', '--status'], {
      ...options, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 4096,
    }))
  } catch (error) {
    const signedOut = error.code === 1 && !error.signal && !error.killed && !error.stdout?.trim() &&
      error.stderr?.trim() === "Error: not signed in; run 'agy login' to sign in"
    return { reason: signedOut ? 'account-signed-out' : 'account-unverified', evidence: {
      exitCode: Number.isInteger(error.code) ? error.code : null,
      timedOut: error.killed === true && error.signal === 'SIGKILL',
      outputLimit: error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      stdoutChars: error.stdout?.length ?? 0, stderrChars: error.stderr?.length ?? 0,
    } }
  }
  const signedIn = /^Signed in as ([a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*)@([a-z0-9-]+(?:\.[a-z0-9-]+)+) \(Google OAuth\)\.$/i.exec(stdout.trim())
  const evidence = { exitCode: 0, signedInFormat: Boolean(signedIn), stdoutChars: stdout.length, stderrChars: stderr.length }
  if (stderr.trim() || !signedIn) return { reason: 'account-unverified', evidence }
  const [, local, domain] = signedIn
  const handle = local.toLowerCase()
  return domain.toLowerCase() === 'gmail.com' && isAgyAccount(handle) &&
    gmailHandle(handle) === gmailHandle(account) ? null : { reason: 'account-mismatch', evidence }
}

function createAgyCloudStarter({ approval, env = process.env, spawnClient, log }) {
  const activeWorkspaces = new Set()
  return async (params, operationId) => {
    if (!approval) return refused('launcher-disabled')
    if (!params || typeof params !== 'object' || Array.isArray(params) ||
        Object.keys(params).some(key => !allowedFields.has(key))) return refused('invalid-launch-request')
    const { projectId, workspaceId, conversationId, model, account, onlyIfIdle } = params
    if (!canonicalUuid(projectId) || !canonicalUuid(workspaceId) ||
        (model !== undefined && !AGY_CLOUD_MODELS.includes(model)) ||
        (account !== undefined && !isAgyAccount(account)) ||
        (conversationId !== undefined && !canonicalUuid(conversationId)) ||
        (onlyIfIdle !== undefined && (onlyIfIdle !== true || conversationId === undefined)) ||
        workspaceId === projectId || conversationId === workspaceId || conversationId === projectId) {
      return refused('invalid-launch-request')
    }
    const approvedProjectId = approval.projectsByAccount ? approval.projectsByAccount.get(account) : approval.projectId
    if (projectId !== approvedProjectId) return refused('project-not-approved')
    if (activeWorkspaces.has(workspaceId)) return refused('workspace-start-in-progress')

    activeWorkspaces.add(workspaceId)
    let dir, client, exit, spawnInvoked = false, releaseRequested = false, closeOutput = ''
    let stage = 'prepare', output = '', lastOutput = 0, inputWrites = 0, observedProject, statusOffset, providerState
    const startedAt = Date.now()
    const fail = (result, cause, evidence) => {
      if (conversationId === undefined || cause === 'busy-status') {
        const showTerminal = conversationId === undefined && ['startup', 'help', 'composer', 'prompt'].includes(stage)
        const terminal = !showTerminal ? undefined : cause === 'output-limit' ? { outputChars: output.length }
          : terminalEvidence(output, projectId)
        const clientExit = exit && { exitCode: exit.exitCode, signal: exit.signal }
        log.warn(`[agy-cloud-start] ${JSON.stringify({ at: new Date().toISOString(),
          operationId: canonicalUuid(operationId) ? operationId : undefined,
          stage, cause, ...result, elapsedMs: Date.now() - startedAt, exit: clientExit, terminal, ...evidence })}`)
      }
      return result
    }
    let releaseWorkspaceOnExit = false
    const releaseWorkspace = async () => {
      activeWorkspaces.delete(workspaceId)
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    const detach = async () => {
      releaseRequested = true
      const closing = Date.now() + 5_000
      client.kill('SIGHUP')
      while (!exit && Date.now() < closing) await delay(100)
      return exit?.exitCode === 0 && !exit.signal ? nativeResumeIdFromExit(closeOutput) : null
    }
    try {
      dir = await mkdtemp(join(tmpdir(), 'tlda-agy-start-'))
      const statusFile = join(dir, 'status.jsonl')
      const logFile = join(dir, 'client.log')
      const logSize = () => lstatSync(logFile, { throwIfNoEntry: false })?.size ?? 0
      // Only this client's native send error after submission counts. AGY
      // can print a valid resume footer and exit successfully after refusal.
      let logOffset
      const readRefusal = async () => {
        if (logSize() <= logOffset) return
        const bytes = (await readFile(logFile)).subarray(logOffset)
        const complete = exit ? bytes.length : bytes.lastIndexOf('\n') + 1
        logOffset += complete
        if (dailyLimit.test(bytes.toString('utf8', 0, complete))) {
          return { ...refused('daily-limit'), refusedAt: new Date().toISOString() }
        }
      }
      const statusSize = () => lstatSync(statusFile, { throwIfNoEntry: false })?.size ?? 0
      const command = [process.execPath, fileURLToPath(import.meta.url), statusFile].map(shellQuote).join(' ')
      const cwd = realpathSync(root)
      const settings = JSON.stringify({
        useG1Credits: false,
        trustedWorkspaces: [cwd],
        statusLine: { type: 'command', command, stack_with_default: true },
      })
      // The native conversation ID, which every later wake needs, is known only
      // once the first turn ends. So that turn only logs in. The server wakes
      // the worker for its first job as soon as the ID is saved.
      const login = `TLDA_AGY_WORKSPACE_ID=${workspaceId} tlda-fleet call login`
      const prompt = !conversationId
        ? `Run \`${login}\`, then end your turn. Do nothing else in this turn, even if the login reply says to check your inbox. Fleet will start a new turn when there is work for you.`
        : `Run \`${login}\`. If login fails, stop. Check \`tlda-fleet call inbox\` once now, between steps and before ending. Read updated task briefs. Reply with the chat ID or task and append time, and what changed. Attach files with Markdown links to absolute paths outside backticks and check the sent thread.`
      const clientEnv = { TERM: 'xterm-256color', PWD: cwd }
      for (const key of ['HOME', 'PATH', 'LANG', 'TMPDIR']) {
        if (env[key]) clientEnv[key] = env[key]
      }
      const spawn = spawnClient ?? (await import('node-pty')).spawn
      // A suffixed model already selects effort. Keep the original flags for older workers.
      const selection = model === undefined ? ['--model', 'gemini-4-neon', '--effort', 'low'] : ['--model', model]
      let executable = 'agy'
      if (account !== undefined) {
        stage = 'account'
        // Resolve once so the status subprocess and the PTY cannot search different PATHs.
        executable = resolveAgyExecutable(cwd, clientEnv.PATH)
        if (!executable) return fail(refused('account-unverified'), 'executable-missing')
        const failure = await agyAccountRefusal(executable, account, { cwd, env: clientEnv })
        if (failure) return fail(refused(failure.reason), 'login-status', { accountProbe: failure.evidence })
      }
      stage = 'spawn'
      spawnInvoked = true
      client = spawn(executable, ['--no-server', '--remote-agent', `--project=${projectId}`,
        ...(conversationId ? [`--conversation=${conversationId}`] : []),
        ...selection, '--settings', settings, '--log-file', logFile],
      { cwd, cols: 512, rows: 40, env: clientEnv })
      stage = 'startup'
      const write = (nextStage, input) => {
        stage = nextStage
        output = ''
        inputWrites++
        client.write(input)
      }
      client.onExit(result => {
        exit = result
        if (releaseWorkspaceOnExit) void releaseWorkspace()
      })
      client.onData(chunk => {
        if (releaseRequested) closeOutput = (closeOutput + chunk).slice(-16_384)
        else if (stage !== 'submitted' && output.length <= 2_000_000) {
          output += chunk
          lastOutput = Date.now()
        }
      })

      const deadline = Date.now() + (conversationId ? RESUME_LIMIT_MS : LAUNCH_LIMIT_MS)
      while (stage !== 'submitted' && !exit && Date.now() < deadline) {
        // The prior launch RPC can have released its PTY while this remote turn is still running.
        const resumeStatus = conversationId ? await readProviderStatus(statusFile) : ''
        if (exit) break
        const lastStatus = statusObservations(resumeStatus).at(-1)
        const state = lastStatus?.id === conversationId ? lastStatus?.state : undefined
        if (state && state !== 'idle') {
          const footerMatches = await detach() === conversationId
          // /help is a local identity check. No inbox prompt has touched
          // the composer yet. Stay conservative once we leave help.
          const beforePrompt = stage === 'startup' || stage === 'help'
          const result = !footerMatches ? unknown('provider-release-unverified')
            : beforePrompt ? refused('conversation-busy') : unknown('provider-turn-unconfirmed')
          fail(result, 'busy-status', { onlyIfIdle: onlyIfIdle === true, inputWrites, footerMatches,
            providerState: state === 'waiting' || activeStates.has(state) ? state : 'unknown' })
          // The ID goes only to the requesting server, never into the log.
          return result.state === 'refused' && activeStates.has(state)
            ? { ...result, conversationId, providerState: state } : result
        }
        const idle = state === 'idle' && resumeStatus.endsWith('\n')
        const canCompose = () => !conversationId || (idle && statusSize() === Buffer.byteLength(resumeStatus))
        if (output.length > 2_000_000) return fail(unknown('provider-project-unverified'), 'output-limit')
        const { lines, composer, helpIndex, emptyComposer, remoteWorkspace } = readScreen(output)
        const quiet = Date.now() - lastOutput >= 350
        if (stage === 'startup' && emptyComposer && remoteWorkspace && (!onlyIfIdle || canCompose())) {
          write('help', '/help\r')
        } else if (stage === 'help' && quiet && helpIndex >= 0) {
          if (lines.findIndex(line => helpVersion.test(line)) !== helpIndex) {
            return fail(unknown('provider-project-unverified'), 'multiple-help-headers')
          }
          const identity = helpIdentity(lines.slice(helpIndex + 1), projectId, conversationId)
          if (identity.reason) return fail(unknown(identity.reason), 'help-identity')
          observedProject = identity.projectId
          if (canCompose()) write('composer', '\x1b')
        } else if (stage === 'composer' && emptyComposer && quiet && canCompose()) {
          // Clear the verified empty composer redraw before capturing the paste echo.
          write('prompt', `\x1b[200~${prompt}\x1b[201~`)
        } else if (stage === 'prompt' && quiet &&
            (composer ? composer.slice(1).trimStart() === prompt : pastedLineMatches(output, prompt))) {
          // A newer status may have arrived after the idle sample was read.
          const offset = statusSize()
          if (!conversationId || (idle && offset === Buffer.byteLength(resumeStatus))) {
            statusOffset = offset
            logOffset = logSize()
            write('submitted', '\r')
          }
        }
        if (stage !== 'submitted' && !exit) await delay(100)
      }
      if (stage !== 'submitted') {
        const idleOnlyStartup = onlyIfIdle && stage === 'startup'
        return fail(unknown(observedProject || idleOnlyStartup ? 'provider-turn-unconfirmed' : 'provider-project-unverified'),
          exit ? 'client-exited' : 'deadline')
      }

      while (true) {
        const refusal = await readRefusal()
        if (refusal) return refusal
        if (exit || Date.now() >= deadline) break
        const observation = await conversationReadyForRelease(statusFile, Boolean(conversationId), statusOffset)
        const { id } = observation
        providerState = observation.providerState
        if (id === projectId || id === workspaceId || (id && conversationId && id !== conversationId)) {
          return fail(unknown('provider-conversation-mismatch'), 'status-identity', { providerState })
        }
        if (id && !exit) {
          // On a fresh start the status line tracks the local conversation.
          // The native exit footer supplies the durable remote resume ID.
          stage = 'detach'
          const resumeId = await detach()
          const finalRefusal = await readRefusal()
          if (finalRefusal) return finalRefusal
          if (exit?.exitCode !== 0 || exit.signal) {
            return fail(unknown('provider-release-unverified'), exit ? 'client-exited' : 'deadline', { providerState })
          }
          if (!resumeId || resumeId === projectId || resumeId === workspaceId ||
              (conversationId && resumeId !== conversationId)) {
            return fail(unknown('provider-release-unverified'), 'native-footer', { providerState, hasFooterId: Boolean(resumeId) })
          }
          return { state: 'started', projectId: observedProject, conversationId: resumeId, verified: true,
            ...(account === undefined ? {} : { account }) }
        }
        await delay(250)
      }
      return fail(unknown(exit ? 'provider-exited-before-confirmation' : 'provider-turn-unconfirmed'),
        exit ? 'client-exited' : 'deadline', { providerState })
    } catch (error) {
      // This native error comes from posix_spawnp itself, before there is a child.
      if (!spawnInvoked || (!client && error?.message === 'posix_spawnp failed.')) {
        return fail(refused('client-spawn-failed'), 'exception')
      }
      return fail(unknown('launcher-failed'), 'exception')
    } finally {
      if (client && !exit) {
        try { client.destroy() } catch { /* the launch outcome is already unknown */ }
      }
      // Destroying the PTY requests a hangup. The child can still be alive.
      if (client && !exit) releaseWorkspaceOnExit = true
      else await releaseWorkspace()
    }
  }
}

export function agyCloudStartHandlers({ envName, configDir, log = console, env, spawnClient }) {
  let approval
  if (envName === 'testing') {
    try { approval = readProjectApproval(configDir) } catch (error) {
      log.warn(`AGY testing launcher is disabled because ${error.message}`)
      return { 'agy-cloud-start': () => refused('launcher-disabled') }
    }
  }
  const start = createAgyCloudStarter({ approval, env, spawnClient, log })
  return {
    'agy-cloud-start': ({ type, id, op, operation_id, fleet_operation, ...params }) => start(params, operation_id || id),
  }
}
