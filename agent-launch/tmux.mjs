import { execFile } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { randomUUID } from 'node:crypto'
import { recordKickoffFailure } from './launch-result.mjs'
import { exactTmuxTarget, exactTmuxTargets, exactTmuxWindowTarget } from '../shared/tmux-target.mjs'
import { AGY_APPROVAL_RE, AGY_TRUST_DIALOG_RE, codexComposerStartup, composerState as paneComposerState, dialogAwaitingKeypress, kickoffMarker } from '../agent-runtime/status-classifier.mjs'
import { AGY_STANDBY_MARKER, AGY_WAKE_LOGIN_TEXT } from './harness/agy.mjs'
import { parseProcessTree, walkSubtree } from './process-tree.mjs'
import { acquirePaneInputLock } from '../shared/pane-input-lock.mjs'

const execFileP = promisify(execFile)
const AGENT_NICE_INCREMENT = 5

// One whole-box process snapshot, for runtime censuses. Under heavy load a
// single `ps` can time out or exit nonzero, and the cap gate reads a failed
// census as an unknown count and refuses the launch -- so one bad sample became
// a refused mint (2026-11-11, load 40-60). A snapshot is retried a bounded
// number of times before it is reported as failed, and the failure says what
// each attempt did instead of the bare "Command failed".
const PS_ARGS = ['-eo', 'pid,ppid,args']
const PS_TIMEOUT_MS = 15000

function describePsFailure(error, elapsedMs) {
  const how = error?.killed || error?.signal
    ? `killed by ${error.signal || 'signal'} after ${elapsedMs}ms (timeout ${PS_TIMEOUT_MS}ms)`
    : `${error?.code !== undefined ? `exit ${error.code}` : (error?.message || 'failed')} after ${elapsedMs}ms`
  const stderr = String(error?.stderr || '').trim()
  return stderr ? `${how}: ${stderr}` : how
}

export async function readProcessSnapshot({
  exec = execFileP, attempts = 3, retryDelayMs = 500,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now,
} = {}) {
  const failures = []
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const started = now()
    try {
      const { stdout } = await exec('ps', PS_ARGS, { timeout: PS_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      return stdout
    } catch (error) {
      failures.push(`attempt ${attempt}: ${describePsFailure(error, now() - started)}`)
      if (attempt < attempts) await sleep(retryDelayMs)
    }
  }
  throw new Error(`ps ${PS_ARGS.join(' ')} failed ${attempts} times (${failures.join('; ')})`)
}

export function tmuxArgs(tmuxSocket, ...args) {
  return [...(tmuxSocket ? ['-L', tmuxSocket] : []), ...args]
}

async function tmux(tmuxSocket, ...args) {
  return execFileP('tmux', tmuxArgs(tmuxSocket, ...exactTmuxTargets(args)), {
    timeout: 5000,
    encoding: 'utf8',
    env: { ...process.env, TMUX: '' },
  })
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

export function nicedAgentCommand(cmd) {
  return `exec /usr/bin/nice -n ${AGENT_NICE_INCREMENT} /bin/zsh -lc ${shellQuote(cmd)}`
}

// Prepare before fence wrapping: neither the outer login shell nor a nested
// fence shell should receive provider credentials in its command argument.
export function privateLaunchCommand(cmd) {
  const script = path.join(os.tmpdir(), `tlda-launch-command-${randomUUID()}.sh`)
  fs.writeFileSync(script, `/bin/rm -f -- ${shellQuote(script)} || return $?\n${cmd}\n`, { mode: 0o600, flag: 'wx' })
  return {
    cmd: `source ${shellQuote(script)}`,
    cleanup: () => fs.rmSync(script, { force: true }),
  }
}

async function enableCrashCapture(session, logPath, { tmuxSocket = process.env.TMUX_SOCKET || null, paneId = null } = {}) {
  if (!logPath) return
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.appendFileSync(logPath, `\n=== spawn ${new Date().toISOString()} session=${session} ===\n`)
  try { await tmux(tmuxSocket, 'pipe-pane', '-o', '-t', paneId || exactTmuxTarget(session), `cat >> ${shellQuote(logPath)}`) } catch {
    // Diagnostic only; startup probing still provides the slower fallback.
  }
}

async function pasteLiteral(session, text, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  const buffer = `tlda-prompt-${process.pid}-${Date.now()}`
  await tmux(tmuxSocket, 'set-buffer', '-b', buffer, text)
  await tmux(tmuxSocket, 'paste-buffer', '-dp', '-b', buffer, '-t', exactTmuxTarget(session))
}

export async function uniqueSessionName(base, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  let session = base
  let n = 2
  while (true) {
    try {
      await tmux(tmuxSocket, 'has-session', '-t', exactTmuxTarget(session))
      session = `${base}-${n++}`
    } catch {
      return session
    }
  }
}

const NODE_FLAGS_WITH_VALUE = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--input-type',
  '--title',
  '--redirect-warnings',
  '--diagnostic-dir',
  '--heapsnapshot-signal',
  '--env-file',
  '--env-file-if-exists',
  '--watch-path',
  '--openssl-config',
  '--icu-data-dir',
  '--v8-pool-size',
])

const NODE_NON_SCRIPT_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-c',
  '--check',
  '--test',
])

function tokenizeLeadingArgs(args, maxTokens = 16) {
  const tokens = []
  const text = String(args || '').trimStart()
  let i = 0
  while (i < text.length && tokens.length < maxTokens) {
    while (i < text.length && /\s/.test(text[i])) i += 1
    if (i >= text.length) break
    let token = ''
    while (i < text.length && !/\s/.test(text[i])) {
      const ch = text[i]
      if (ch === "'" || ch === '"') {
        const quote = ch
        i += 1
        while (i < text.length && text[i] !== quote) {
          if (quote === '"' && text[i] === '\\' && i + 1 < text.length) i += 1
          token += text[i]
          i += 1
        }
        if (i < text.length && text[i] === quote) i += 1
      } else {
        token += ch
        i += 1
      }
    }
    tokens.push(token)
  }
  return tokens
}

function parseProcessCommand(args) {
  const tokens = tokenizeLeadingArgs(args, 16)
  let idx = 0
  if (idx < tokens.length && /(?:^|[/\\])env$/i.test(tokens[idx])) {
    idx += 1
    while (idx < tokens.length) {
      const tok = tokens[idx]
      if (tok === '--') {
        idx += 1
        break
      }
      if (tok === '-u' || tok === '--unset') {
        idx += 2
        continue
      }
      if (tok.startsWith('-')) {
        idx += 1
        continue
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx += 1
        continue
      }
      break
    }
  }
  const executable = tokens[idx] || ''
  if (!executable) return { executable: '', entrypoint: '', firstArg: '', isNodeEvalOrTest: false }
  if (!/(?:^|[/\\])node(?:\.exe)?$/i.test(executable)) {
    return { executable, entrypoint: '', firstArg: tokens[idx + 1] || '', isNodeEvalOrTest: false }
  }
  idx += 1
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok === '--') {
      idx += 1
      break
    }
    if (
      NODE_NON_SCRIPT_FLAGS.has(tok)
      || tok.startsWith('--eval=')
      || tok.startsWith('--print=')
      || tok.startsWith('--test-')
      || tok.startsWith('--test=')
    ) {
      return { executable, entrypoint: '', firstArg: '', isNodeEvalOrTest: true }
    }
    if (NODE_FLAGS_WITH_VALUE.has(tok)) {
      idx += 2
      continue
    }
    if (tok.startsWith('-')) {
      idx += 1
      continue
    }
    return { executable, entrypoint: tok, firstArg: tokens[idx + 1] || '', isNodeEvalOrTest: false }
  }
  return { executable, entrypoint: '', firstArg: '', isNodeEvalOrTest: false }
}

function isTldaInfrastructureOrCliTarget(target) {
  if (!target) return false
  return /(?:^|[/\\])(?:mcp-server[/\\](?:index|fleet-server)\.mjs|@playwright[/\\]mcp[/\\][^/\\]+|(?:packages[/\\])?cli[/\\][^/\\]+|tlda(?:-dev)?(?:\.(?:m?js|cjs|exe))?|(?:daemon|bin)[/\\](?:fleet-daemon|fleet-jsonl-ingester|fence-seatbelt|live-watcher|reclaim-build-caches)\.mjs|server[/\\](?:unified-server|fleet-service)\.mjs|packages[/\\]bot[/\\]index\.mjs)$/i.test(target)
    || /(?:\.test|-test)\.(?:m?js|cjs)$/i.test(target)
}

function isTldaInfrastructureOrCli(args) {
  const { executable, entrypoint, firstArg, isNodeEvalOrTest } = parseProcessCommand(args)
  if (isNodeEvalOrTest) return true
  if (/(?:^|[/\\])codex(?:\.exe)?$/i.test(entrypoint || executable) && firstArg === 'app-server') {
    return true
  }
  return isTldaInfrastructureOrCliTarget(executable) || isTldaInfrastructureOrCliTarget(entrypoint)
}

function isCliHarnessRuntime(args) {
  if (isTldaInfrastructureOrCli(args)) return false
  const { executable, entrypoint } = parseProcessCommand(args)
  const target = entrypoint || executable
  return /(?:^|[/\\])(agy|claude|codex|goose|muse(?:-bin-[\w.-]+)?)(?:\.exe)?$/i.test(target)
}

function isBotRuntime(args) {
  if (isTldaInfrastructureOrCli(args) || isCliHarnessRuntime(args)) return false
  const { executable, entrypoint } = parseProcessCommand(args)
  return /(?:^|[/\\])node(?:\.exe)?$/i.test(executable) && /\.(?:m?js|cjs)$/i.test(entrypoint)
}

function isHarnessRuntime(args) {
  // A shell can mention the command it will run without having started it.
  // Match the executable (including Node harness launchers), as the census does.
  return isCliHarnessRuntime(args) || isBotRuntime(args)
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isTmuxProcess(args) {
  return /^(?:[^\s]*[/\\])?tmux(?:\.exe)?(?:\s|$)/.test(args)
}

function isHarnessRuntimeForKind(args, harness) {
  if (isTldaInfrastructureOrCli(args)) return false
  if (!harness) return isHarnessRuntime(args)
  const { executable, entrypoint } = parseProcessCommand(args)
  const target = entrypoint || executable
  if (harness === 'claude') return /(?:^|[/\\])claude(?:\.exe)?$/i.test(target)
  if (harness === 'codex') return /(?:^|[/\\])codex(?:\.exe)?$/i.test(target)
  if (harness === 'muse') return /(?:^|[/\\])muse(?:-bin-[\w.-]+)?(?:\.exe)?$/i.test(target)
  if (harness === 'agy') return /(?:^|[/\\])agy(?:\.exe)?$/i.test(target)
  if (harness === 'goose') return /(?:^|[/\\])goose(?:\.exe)?$/i.test(target)
  if (harness === 'bot') return isBotRuntime(args)
  return isHarnessRuntime(args)
}

function inferBotName({ mintId = null, sessionId = null } = {}) {
  for (const id of [mintId, sessionId]) {
    const match = typeof id === 'string' ? id.match(/^bot:[^:]+:([^:\s'"]+)$/) : null
    if (match?.[1]) return match[1]
  }
  return null
}

function extractExplicitSessionIdFromArgs(lineageArgs) {
  for (const line of lineageArgs) {
    const match = line.match(
      /(?:^|\s)(?:--resume|--session-id|--conversation|resume)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s'"]+))/,
    )
    const value = match ? (match[1] || match[2] || match[3] || null) : null
    if (value && !value.startsWith('-')) return value
  }
  return null
}

function extractEnvValueFromArgs(lineageArgs, names) {
  const pattern = new RegExp(
    `(?:^|[\\s'"])(?:mcp_servers\\.tlda\\.env\\.)?(?:${names.map(escapeRegExp).join('|')})=(?:"([^"]+)"|'([^']+)'|([^\\s'"]+))`,
  )
  for (const line of lineageArgs) {
    const match = line.match(pattern)
    const value = match ? (match[1] || match[2] || match[3] || null) : null
    if (value) return value
  }
  return null
}

function inferBotEnvName({ envName = null, daemonKey = null, mintId = null, sessionId = null } = {}) {
  if (envName) return envName
  for (const id of [mintId, sessionId]) {
    const match = typeof id === 'string' ? id.match(/^bot:([^:]+):/) : null
    if (match?.[1]) return match[1]
  }
  if (typeof daemonKey === 'string' && daemonKey.includes(':')) {
    return daemonKey.split(':').slice(1).join(':') || null
  }
  return null
}

function scanLiveSessionInPs(psText, {
  harness = null,
  sessionId = null,
  mintId = null,
  fleetId = null,
  envName = null,
  daemonKey = null,
  botScript = null,
  excludePid = process.pid,
} = {}) {
  const { children, argsByPid } = parseProcessTree(psText)
  const parentByPid = new Map()
  for (const [ppid, childPids] of children) {
    for (const childPid of childPids) parentByPid.set(childPid, ppid)
  }

  const effectiveEnvName = inferBotEnvName({ envName, daemonKey, mintId, sessionId })
  const effectiveMintId = mintId || (harness === 'bot' ? sessionId : null)
  const sessionTokenRe = (sessionId && harness !== 'bot')
    ? new RegExp(`(?:^|[\\s'"=/])${escapeRegExp(sessionId)}(?:$|[\\s'"])`)
    : null
  const mintEnvRe = effectiveMintId
    ? new RegExp(`(?:^|[\\s'"])(?:mcp_servers\\.tlda\\.env\\.)?(?:FLEET_MINT_ID|FLEET_LOCAL_ID)=(?:"${escapeRegExp(effectiveMintId)}"|'${escapeRegExp(effectiveMintId)}'|${escapeRegExp(effectiveMintId)}(?:$|[\\s'"]))|tlda-muse-launch[/\\\\]${escapeRegExp(effectiveMintId)}(?:$|[\\s'"/\\\\])`)
    : null
  const fleetEnvRe = fleetId
    ? new RegExp(`(?:^|[\\s'"])(?:mcp_servers\\.tlda\\.env\\.)?FLEET_ID=(?:"${escapeRegExp(fleetId)}"|'${escapeRegExp(fleetId)}'|${escapeRegExp(fleetId)}(?:$|[\\s'"]))|agent-hook\\?agent=${escapeRegExp(encodeURIComponent(fleetId))}`)
    : null
  const gooseShortId = (harness === 'goose' && (fleetId || effectiveMintId))
    ? `fleet-${String(fleetId || effectiveMintId).replace(/^fleet:/, '').slice(0, 8)}`
    : null
  const gooseNameRe = gooseShortId
    ? new RegExp(`(?:^|\\s)--name(?:\\s+|=)(?:"${escapeRegExp(gooseShortId)}"|'${escapeRegExp(gooseShortId)}'|${escapeRegExp(gooseShortId)}(?:$|[\\s'"]))`)
    : null
  const botScriptRe = (harness === 'bot' && botScript)
    ? new RegExp(`(?:^|[\\s'"])${escapeRegExp(botScript)}(?:$|[\\s'"])`)
    : null

  const openFileCandidatePids = []

  for (const [pid, args] of argsByPid) {
    if (Number(pid) === Number(excludePid)) continue
    if (!isHarnessRuntimeForKind(args, harness)) continue

    const lineageArgs = [args]
    const visited = new Set([pid])
    let cur = parentByPid.get(pid)
    while (cur && Number(cur) > 1 && !visited.has(cur) && argsByPid.has(cur)) {
      visited.add(cur)
      const parentArgs = argsByPid.get(cur) || ''
      if (isTmuxProcess(parentArgs) || isTldaInfrastructureOrCli(parentArgs)) break
      lineageArgs.push(parentArgs)
      cur = parentByPid.get(cur)
    }

    const explicitSessionId = extractExplicitSessionIdFromArgs(lineageArgs)
    if (explicitSessionId && sessionId && explicitSessionId !== sessionId) {
      continue
    }

    const explicitMintId = extractEnvValueFromArgs(lineageArgs, ['FLEET_MINT_ID', 'FLEET_LOCAL_ID'])
    if (explicitMintId && effectiveMintId && explicitMintId !== effectiveMintId) {
      continue
    }

    const explicitEnvName = extractEnvValueFromArgs(lineageArgs, ['TLDA_ENV'])
    if (explicitEnvName && effectiveEnvName && explicitEnvName !== effectiveEnvName) {
      continue
    }

    const explicitDaemonKey = extractEnvValueFromArgs(lineageArgs, ['FLEET_DAEMON_KEY'])
    if (explicitDaemonKey && daemonKey && explicitDaemonKey !== daemonKey) {
      continue
    }

    if (sessionTokenRe && lineageArgs.some(line => sessionTokenRe.test(line))) {
      return { match: { pid, args, matchedBy: 'session-id' }, openFileCandidatePids, argsByPid }
    }

    if (mintEnvRe && lineageArgs.some(line => mintEnvRe.test(line))) {
      return { match: { pid, args, matchedBy: 'mint-id' }, openFileCandidatePids, argsByPid }
    }

    const procIsBot = harness === 'bot' || (!harness && isBotRuntime(args))
    const botNeedsEnvDisambiguation = procIsBot && Boolean(effectiveMintId || effectiveEnvName || daemonKey)
    const botEnvConfirmedInArgs = !botNeedsEnvDisambiguation
      || Boolean(
        (effectiveMintId && explicitMintId === effectiveMintId)
        || (effectiveEnvName && explicitEnvName === effectiveEnvName)
        || (daemonKey && explicitDaemonKey === daemonKey),
      )

    if (fleetEnvRe && botEnvConfirmedInArgs && lineageArgs.some(line => fleetEnvRe.test(line))) {
      return { match: { pid, args, matchedBy: 'fleet-id' }, openFileCandidatePids, argsByPid }
    }
    if (gooseNameRe && lineageArgs.some(line => gooseNameRe.test(line))) {
      return { match: { pid, args, matchedBy: 'goose-session-name' }, openFileCandidatePids, argsByPid }
    }
    if (botScriptRe && lineageArgs.some(line => botScriptRe.test(line))) {
      if (botEnvConfirmedInArgs) {
        return { match: { pid, args, matchedBy: 'bot-script' }, openFileCandidatePids, argsByPid }
      }
      openFileCandidatePids.push(pid)
      continue
    }

    if (!procIsBot && sessionId && !explicitSessionId) {
      openFileCandidatePids.push(pid)
    }
  }

  return { match: null, openFileCandidatePids, argsByPid }
}

export function findLiveSessionProcessInPs(psText, options = {}) {
  return scanLiveSessionInPs(psText, options).match
}

export async function readOpenFiles(pids, { exec = execFileP } = {}) {
  if (!Array.isArray(pids) || pids.length === 0) return ''
  try {
    const { stdout } = await exec('lsof', ['-Fn', '-p', pids.join(',')], {
      timeout: 5000,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    })
    return stdout || ''
  } catch (error) {
    return typeof error?.stdout === 'string' ? error.stdout : ''
  }
}

export async function findLiveSessionProcess({
  harness = null,
  observedPid = null,
  sessionId = null,
  mintId = null,
  fleetId = null,
  envName = null,
  daemonKey = null,
  botScript = null,
  botPidFile = null,
  botHeartbeatFile = null,
  excludePid = process.pid,
  readProcessSnapshot: readPs = readProcessSnapshot,
  readOpenFiles: readFiles = readOpenFiles,
} = {}) {
  if (!sessionId && !mintId && !fleetId) return null
  const psText = await readPs()
  const effectiveEnvName = inferBotEnvName({ envName, daemonKey, mintId, sessionId })
  const { match, openFileCandidatePids, argsByPid } = scanLiveSessionInPs(psText, {
    harness,
    sessionId,
    mintId,
    fleetId,
    envName: effectiveEnvName,
    daemonKey,
    botScript,
    excludePid,
  })
  if (match) return match
  // Once the terminal exits, its child can outlive the parent that carried
  // the session arguments. A surviving PID can veto an exit, never select
  // a process to stop.
  if (observedPid != null && argsByPid.has(String(observedPid))) {
    return { pid: String(observedPid), matchedBy: 'observed-pid' }
  }

  if (
    openFileCandidatePids.length > 0
    && (!harness || harness === 'muse' || harness === 'agy' || harness === 'codex' || harness === 'bot')
  ) {
    const lsofText = await readFiles(openFileCandidatePids)
    if (lsofText) {
      const matchers = []
      if (sessionId && harness !== 'bot') {
        matchers.push(new RegExp(`(?:^|[/\\\\-])${escapeRegExp(sessionId)}(?:$|[./\\\\])`))
      }
      if (harness === 'bot') {
        if (botPidFile) matchers.push(new RegExp(`${escapeRegExp(botPidFile)}$`))
        if (botHeartbeatFile) matchers.push(new RegExp(`${escapeRegExp(botHeartbeatFile)}$`))
        const botName = inferBotName({ mintId, sessionId })
        if (botName && effectiveEnvName) {
          matchers.push(new RegExp(`(?:^|[/\\\\])${escapeRegExp(botName)}\\.${escapeRegExp(effectiveEnvName)}\\.(?:pid|heartbeat|health\\.sqlite)$`))
        }
      }
      if (matchers.length > 0) {
        const candidatePidSet = new Set(openFileCandidatePids.map(String))
        let currentPid = null
        for (const rawLine of String(lsofText).split('\n')) {
          const line = rawLine.trim()
          if (!line) continue
          if (line.startsWith('p')) {
            const parsedPid = line.slice(1).trim()
            currentPid = candidatePidSet.has(parsedPid) ? parsedPid : null
          } else if (line.startsWith('n') && currentPid && matchers.some(re => re.test(line.slice(1)))) {
            return {
              pid: currentPid,
              args: argsByPid.get(currentPid) || '',
              matchedBy: 'open-file',
            }
          }
        }
      }
    }
  }

  return null
}

// A bare interactive or login shell and nothing else: `-zsh`, `zsh`,
// `/bin/zsh`, optionally `-l`/`-i`. A shell running a command (`zsh -lc ...`,
// a launch script) is not one.
const BARE_SHELL_RE = /^-?(?:\/\S*\/)?(?:zsh|bash|sh|fish|dash|ksh)(?:\s+-[il]+)*$/

// Every pane is a bare shell with no child process: a harness that exited
// and left its pane at a prompt (classroom-deputy-sol, 2026-12-05).
export function shellOnlyPanes(panePids, psText) {
  const { children, argsByPid } = parseProcessTree(psText)
  return panePids.length > 0 && panePids.every(pid =>
    BARE_SHELL_RE.test((argsByPid.get(String(pid)) || '').trim()) && !(children.get(String(pid)) || []).length)
}

export function runtimeStateFromProcessList(panePids, psText) {
  const { children, argsByPid } = parseProcessTree(psText)
  // FIRST match in traversal order, not a uniqueness requirement -- unlike the
  // harness resolvers, which share the walk but demand exactly one.
  for (const pid of walkSubtree(panePids, children)) {
    const args = argsByPid.get(pid) || ''
    if (isHarnessRuntime(args)) {
      const envValue = name => {
        const match = args.match(
          new RegExp(`(?:^|\\s)(?:mcp_servers\\.tlda\\.env\\.)?${name}=(?:"([^"]+)"|'([^']+)'|([^\\s]+))`),
        )
        return match ? (match[1] || match[2] || match[3] || null) : null
      }
      const daemonKey = envValue('FLEET_DAEMON_KEY')
      const fleetId = envValue('FLEET_ID')
      const envName = envValue('TLDA_ENV')
      const descendants = walkSubtree(children.get(pid) || [], children)
      const mcp = descendants.some(child => /mcp-server[/\\](?:index|fleet-server)\.mjs|(?:^|[/\\])tlda-mcp(?:\s|$)/.test(argsByPid.get(child) || ''))
      // The code host and MCP server outlive individual turns. Their children
      // can still be running a command after the harness has returned to idle.
      const workPid = isHarnessRuntimeForKind(args, 'codex') && descendants.find(child => {
        const { executable, entrypoint } = parseProcessCommand(argsByPid.get(child) || '')
        return !/(?:^|[/\\])(?:codex-code-mode-host|tlda-mcp|mcp-server[/\\](?:index|fleet-server)\.mjs)$/.test(entrypoint || executable)
      })
      return { runtime: true, runtimePid: pid, mcp, daemonKey, fleetId, envName, ...(workPid ? { workPid } : {}) }
    }
  }
  return { runtime: false, mcp: false, daemonKey: null, fleetId: null, envName: null }
}

// `probed` says whether this answer is an observation or a failure to observe.
// `runtime: false` alone cannot tell those apart: it is returned both when tmux
// answered and the session has no runtime, and when the catch below fired
// because tmux was missing or `ps` blew its 5s timeout. Every caller that only
// reads `runtime` treats "I could not look" as "nothing is there", which is
// safe for a retry and unsafe for anything destructive -- and the two diverge
// exactly under load, when `ps` is slowest and the wrong answer is likeliest.
// A caller about to do something irreversible must require `probed`.
export async function sessionRuntimeState(session, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  try {
    const panes = await tmux(tmuxSocket, 'list-panes', '-t', exactTmuxTarget(session), '-F', '#{pane_pid} #{session_attached} #{session_id} #{session_created} #{pid}')
    const rows = panes.stdout.trim().split('\n').map(line => line.trim().split(/\s+/)).filter(row => row[0])
    const panePids = rows.map(row => row[0])
    const attached = rows.some(row => Number(row[1]) > 0)
    // tmux answered and the session has no panes. That is an observation.
    if (!panePids.length) return { runtime: false, mcp: false, daemonKey: null, fleetId: null, envName: null, probed: true }
    const psText = await readProcessSnapshot()
    const state = runtimeStateFromProcessList(panePids, psText)
    // shellOnly is reported only for a session no client is viewing: a person
    // at that prompt may be about to type.
    const bareShell = !state.runtime && shellOnlyPanes(panePids, psText)
    const [panePid, clients, id, created, serverPid] = rows[0]
    const terminal = rows.length === 1 ? { id, created: Number(created), serverPid, panePid, clients: Number(clients) } : null
    return { ...state, terminal, bareShell, attached, shellOnly: bareShell && !attached, probed: true }
  } catch {
    // Missing tmux sessions or ps failures mean no confirmed runtime.
  }
  return { runtime: false, mcp: false, daemonKey: null, fleetId: null, envName: null, probed: false }
}

// What a live pane holds, for a launch that declined to replace it.
export async function livePaneDescription(session, options = {}, { probe = sessionRuntimeState } = {}) {
  const state = await probe(session, options).catch(() => ({ probed: false }))
  if (!state.probed) return 'a live pane that could not be inspected'
  if (state.runtime) return 'a live pane running a harness'
  if (state.bareShell) {
    return state.attached
      ? 'a live pane at a bare shell prompt, with a client attached'
      : 'a live pane at a bare shell prompt (its harness has exited)'
  }
  return 'a live pane running a process that is not a harness'
}

export async function sessionHasRuntime(session, options = {}) {
  return (await sessionRuntimeState(session, options)).runtime
}

// Do the session's pane pids exist, regardless of what they run? This is the
// P1 never-joined alive-test — the design's own "pane pid dead / session
// vanished" (air-settle §5), NOT agent-runtime detection. A pane holding a
// live non-agent process (a stray shell, a bare sleep) is a live process, and
// AWAKE=PROCESS forbids the interpretation layer that would call it dead.
// `alive` is any pane pid signalling OK (EPERM counts: the process exists but
// is un-signallable); `probed: false` is a failure to look (tmux unreachable
// or an indeterminate signal check), never an observation of death.
export async function sessionPaneAlive(session, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  let panes
  try {
    panes = await tmux(tmuxSocket, 'list-panes', '-t', exactTmuxTarget(session), '-F', '#{pane_pid}')
  } catch {
    return { probed: false, alive: false, pids: [] }
  }
  const pids = panes.stdout.trim().split(/\s+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n > 0)
  // tmux answered and the session has no panes. That is an observation.
  if (!pids.length) return { probed: true, alive: false, pids: [] }
  let alive = false
  for (const pid of pids) {
    try {
      process.kill(pid, 0)
      alive = true
      break
    } catch (error) {
      // ESRCH is the observation (no such process); EPERM is existence
      // without permission. Anything else is a failure to look, not death.
      if (error?.code === 'EPERM') { alive = true; break }
      if (error?.code !== 'ESRCH') return { probed: false, alive: false, pids }
    }
  }
  return { probed: true, alive, pids }
}

// Which tmux sessions exist, and whether that list is an observation.
//
// `sessionRuntimeState` cannot answer "this session does not exist": its probe
// starts with `list-panes -t <session>`, which fails identically for a session
// that is absent and for a tmux that could not be reached, so both come back
// `probed: false`. A caller deciding whether to spawn needs those apart -- the
// first is proof of absence and the second is proof of nothing.
//
// A missing socket is tmux's other first-launch answer for an absent server.
// Missing executables, denied access and interrupted probes remain unknown.
export function tmuxServerAbsent(error) {
  if (error?.code !== 1 || error.killed || error.signal) return false
  const stderr = String(error?.stderr || '').trim()
  return /^(?:no server running(?: on \/[^\n]+)?|no sessions|error connecting to \/[^\n]+ \(No such file or directory\))$/i.test(stderr)
}

export async function listSessionNames({ tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  try {
    const { stdout } = await tmux(tmuxSocket, 'list-sessions', '-F', '#{session_name}')
    return { probed: true, names: stdout.split('\n').map(line => line.trim()).filter(Boolean) }
  } catch (error) {
    const text = `${error?.stderr || ''} ${error?.message || ''}`
    if (tmuxServerAbsent(error)) return { probed: true, names: [] }
    // A caller that has to refuse because the count is unknown should be able to
    // say what tmux actually reported, rather than sending the reader to a log.
    return { probed: false, names: [], error: text.trim() || 'tmux list-sessions failed' }
  }
}

// Which tmux sessions still have something running in them.
//
// Under `remain-on-exit` a session outlives the process it was started for: the
// pane goes `dead` and the session name stays. So a name in `listSessionNames`
// answers "does this session exist", which is the right question when deciding
// whether a seat can be reclaimed, and the wrong one when asking what the box is
// carrying -- an exited pane holds a name and no process.
//
// Same probe contract as `listSessionNames`: `probed: false` is a failure to
// look, not an observation of an idle box.
// Splits `#{session_name}\t#{pane_dead}` pane rows into the sessions that still
// have a running pane and the sessions that exist at all. A session is running
// if any one of its panes is.
export function splitRunningSessions(stdout) {
  const running = new Set()
  const seen = new Set()
  for (const line of String(stdout || '').split('\n')) {
    const [name, deadFlag] = line.split('\t')
    const session = (name || '').trim()
    if (!session) continue
    seen.add(session)
    if (deadFlag?.trim() !== '1') running.add(session)
  }
  return { names: [...running], sessions: [...seen] }
}

export async function listRunningSessionNames({ tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  try {
    const { stdout } = await tmux(tmuxSocket, 'list-panes', '-a', '-F', '#{session_name}\t#{pane_dead}')
    return { probed: true, ...splitRunningSessions(stdout) }
  } catch (error) {
    const text = `${error?.stderr || ''} ${error?.message || ''}`
    if (tmuxServerAbsent(error)) return { probed: true, names: [], sessions: [] }
    return { probed: false, names: [], sessions: [], error: text.trim() || 'tmux list-panes failed' }
  }
}

// A live pane can be only a shell left behind by a failed launch. For cap
// admission, verify a runtime beneath it, using one process snapshot for the
// whole box. Never return process arguments: they can contain credentials.
export function runtimeSessionsFromProcessList(paneText, psText) {
  const panes = new Map()
  const sessionNames = new Set()
  const paneIds = []
  const deadPanes = []
  for (const line of String(paneText || '').split('\n')) {
    const [name, dead, pid, paneId, status, signal] = line.split('\t')
    if (name) sessionNames.add(name)
    if (paneId) paneIds.push(paneId)
    if (!name) continue
    if (dead === '1') {
      if (paneId) deadPanes.push({ session: name, paneId, status: status || null, signal: signal || null })
      continue
    }
    if (!panes.has(name)) panes.set(name, [])
    panes.get(name).push({ pid, paneId })
  }
  const { children, argsByPid } = parseProcessTree(psText)
  const names = []
  const runtimePanes = []
  const uncertain = []
  for (const [session, entries] of panes) {
    // Match the executable, not a harness name mentioned in a shell command.
    const running = entries.filter(({ pid }) => walkSubtree([pid], children)
      .some(child => isHarnessRuntime(argsByPid.get(child) || '')))
    if (running.length) {
      names.push(session)
      for (const { paneId } of running) if (paneId) runtimePanes.push({ session, paneId })
    } else if (entries.some(({ pid }) => !argsByPid.has(pid))) {
      uncertain.push(`${session}: pane process absent from ps snapshot`)
    }
  }
  return { names, uncertain, probed: uncertain.length === 0, sessionNames: [...sessionNames], paneIds, runtimePanes, deadPanes, panesProbed: true }
}

export async function listRuntimeSessionNames({ tmuxSocket = process.env.TMUX_SOCKET || null, snapshot = readProcessSnapshot } = {}) {
  let paneText
  try {
    const panes = await tmux(tmuxSocket, 'list-panes', '-a', '-F', '#{session_name}\t#{pane_dead}\t#{pane_pid}\t#{pane_id}\t#{pane_dead_status}\t#{pane_dead_signal}')
    paneText = panes.stdout
  } catch (error) {
    const detail = `${error?.stderr || ''} ${error?.message || ''}`.trim()
    if (tmuxServerAbsent(error)) {
      return { probed: true, names: [], uncertain: [], sessionNames: [], paneIds: [], panesProbed: true, observedAt: new Date().toISOString() }
    }
    return { probed: false, names: [], uncertain: [`tmux: ${detail}`], panesProbed: false, observedAt: new Date().toISOString() }
  }
  try {
    const ps = await snapshot()
    let result = runtimeSessionsFromProcessList(paneText, ps)
    if (result.uncertain.length > 0) {
      // A pane process that exited between `tmux list-panes` and `ps` (ESRCH)
      // is no longer running; a newly forked or transient PID race is resolved
      // by one merged second `ps` snapshot.
      const filteredPaneLines = String(paneText || '').split('\n').map(line => {
        const [name, dead, pid, paneId] = line.split('\t')
        if (!name || dead === '1') return line
        const numPid = Number(pid)
        if (Number.isInteger(numPid) && numPid > 0) {
          try {
            process.kill(numPid, 0)
          } catch (err) {
            if (err?.code === 'ESRCH') return [name, '1', pid, paneId].join('\t')
          }
        }
        return line
      }).join('\n')
      const retryPs = await snapshot()
      // ESRCH excludes a vanished PID from the runtime count. Only tmux's
      // original pane records establish a positively observed pane exit.
      result = { ...runtimeSessionsFromProcessList(filteredPaneLines, `${ps}\n${retryPs}`), deadPanes: result.deadPanes }
    }
    return { ...result, observedAt: new Date().toISOString() }
  } catch (error) {
    const sessions = [...new Set(paneText.split('\n').map(line => line.split('\t')).filter(([, dead]) => dead !== '1').map(([name]) => name).filter(Boolean))]
    return { ...runtimeSessionsFromProcessList(paneText, ''), probed: false, names: [], uncertain: [`${error.message}; unverified sessions: ${sessions.join(', ') || '(none)'}`], observedAt: new Date().toISOString() }
  }
}

// Read the launch's own pane before cap cleanup or respawn discards it.
// A session name can be reused, and a live pane can contain old error text.
export async function exitedPaneOutput({ session, paneId }, { tmuxSocket } = {}) {
  try {
    // tmux scrolls the first line into history to draw "Pane is dead".
    const { stdout } = await tmux(tmuxSocket, 'display-message', '-p', '-t', paneId,
      '#{session_name}\t#{pane_id}\t#{pane_dead}', ';', 'capture-pane', '-p', '-J', '-S', '-1', '-t', paneId)
    const [identity, ...lines] = stdout.split('\n')
    return identity === `${session}\t${paneId}\t1` ? lines.join('\n') : null
  } catch (error) {
    if (tmuxServerAbsent(error) || /^can't find pane: %\d+$/i.test(error.stderr?.trim())) return ''
    return null // A failed probe alone is no evidence of exit.
  }
}

// A launch may stop only the pane spawnTmux actually reported creating. A
// successful kill command is insufficient: confirm that exact pane is gone.
export async function terminateOwnedTmuxPane({ session, paneId, deadOnly = false }, { tmuxSocket = process.env.TMUX_SOCKET || null, tmuxExec = tmux } = {}) {
  async function inspect() {
    try {
      const { stdout } = await tmuxExec(tmuxSocket, 'list-panes', '-a', '-F', '#{pane_id}\t#{session_name}')
      return { probed: true, rows: stdout.trim().split('\n').filter(Boolean).map(line => line.split('\t')) }
    } catch (error) {
      const reason = `${error.stderr || ''} ${error.message || ''}`.trim()
      if (/no server running|no sessions/i.test(reason)) return { probed: true, rows: [] }
      return { probed: false, rows: [], reason }
    }
  }
  const before = await inspect()
  if (!before.probed) return { confirmedGone: false, reason: before.reason }
  if (!paneId) {
    return before.rows.some(([, name]) => name === session)
      ? { confirmedGone: false, reason: `${session} exists but this launch did not report an owned pane` }
      : { confirmedGone: true }
  }
  const owned = before.rows.find(([id]) => id === paneId)
  if (!owned) return { confirmedGone: true }
  if (owned[1] !== session || !/^%\d+$/.test(paneId)) {
    return { confirmedGone: false, reason: `pane ${paneId} is not owned by launch session ${session}` }
  }
  let stopError = null
  try {
    if (deadOnly) {
      // Evaluate the condition inside tmux so a respawn of this pane cannot
      // become the target between a separate death check and the kill.
      await tmuxExec(tmuxSocket, 'if-shell', '-F', '-t', paneId, '#{pane_dead}', `kill-pane -t ${paneId}`)
    } else {
      await tmuxExec(tmuxSocket, 'kill-pane', '-t', paneId)
    }
  } catch (error) { stopError = error.message }
  const after = await inspect()
  if (after.probed && !after.rows.some(([id]) => id === paneId)) return { confirmedGone: true }
  return { confirmedGone: false, reason: after.reason || stopError || `pane ${paneId} remains after ${deadOnly ? 'conditional cleanup of the dead pane' : 'kill-pane'}` }
}

// Did we observe that nothing is running, as opposed to failing to observe?
// Only a completed probe can answer yes. Callers about to do something
// irreversible -- retiring an identity, marking a seat dead -- must ask this
// rather than negating `runtime`, because `!runtime` is also true when the probe
// never ran.
export function sessionConfirmedDead(state) {
  return !!state?.probed && !state.runtime
}

export async function terminateTmuxSession(session, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  if (!session) return true
  try {
    await tmux(tmuxSocket, 'kill-session', '-t', exactTmuxTarget(session))
    return true
  } catch {
    try {
      await tmux(tmuxSocket, 'has-session', '-t', exactTmuxTarget(session))
      return false
    } catch {
      return true
    }
  }
}

// `report.paneId` is the pane the launch ran in: the dead seat respawned, or
// the pane tmux created with the session. The launch script is typed into that
// pane by id, so a pane or window made current meanwhile cannot receive it.
export const claudePaneIdentityFormat = '#{pid}/#{session_id}/#{pane_id}/#{pane_pid}/#{pane_dead}'

export async function spawnTmux(session, cwd, cmd, { autoDismiss = true, sendKeys = false, tmuxSocket = process.env.TMUX_SOCKET || null, crashLogPath = null, report = {}, onStartupProblem = null, tmuxExec = tmux } = {}) {
  const launchViaShell = sendKeys || !!crashLogPath
  const launchCommand = nicedAgentCommand(cmd)
  let seat = null
  try {
    const { stdout } = await tmuxExec(tmuxSocket, 'display-message', '-p', '-t', exactTmuxTarget(session), '#{pane_id} #{pane_dead}')
    const [paneId, dead] = stdout.trim().split(/\s+/)
    if (/^%\d+$/.test(paneId || '')) seat = { paneId, dead: dead === '1' }
  } catch {
    // No such session.
  }
  if (seat) {
    // A generic launch operation never replaces or deletes a live pane, even a
    // shell-only or otherwise unusable one. Its owner must decide whether an
    // explicitly destructive lifecycle operation is appropriate.
    if (!seat.dead) return false
    const args = ['respawn-pane', '-t', seat.paneId, '-c', cwd]
    if (!launchViaShell) args.push(launchCommand)
    try {
      await tmuxExec(tmuxSocket, ...args)
    } catch {
      return false
    }
    report.paneId = seat.paneId
  } else {
    const args = ['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', session, '-c', cwd]
    if (!launchViaShell) args.push(launchCommand)
    const { stdout } = await tmuxExec(tmuxSocket, ...args)
    const paneId = stdout.trim()
    if (!/^%\d+$/.test(paneId)) throw new Error(`tmux did not name the pane it created for ${session}: ${JSON.stringify(paneId)}`)
    report.paneId = paneId
  }
  const paneId = report.paneId
  const claudePaneIdentity = autoDismiss
    ? await tmuxExec(tmuxSocket, 'display-message', '-p', '-t', paneId, claudePaneIdentityFormat)
      .then(({ stdout }) => stdout.trim(), () => null)
    : null
  await enableCrashCapture(session, crashLogPath, { tmuxSocket, paneId })
  await tmux(tmuxSocket, 'set-option', '-t', exactTmuxTarget(session), 'window-size', 'manual')
  await tmux(tmuxSocket, 'resize-window', '-t', exactTmuxTarget(session), '-x', '120', '-y', '40')
  if (launchViaShell) {
    const script = path.join(os.tmpdir(), `tlda-launch-${process.pid}-${Date.now()}.sh`)
    fs.writeFileSync(script, `${launchCommand}\n`, { mode: 0o600 })
    await tmuxExec(tmuxSocket, 'send-keys', '-t', report.paneId, '--', `source ${script}`)
    await tmuxExec(tmuxSocket, 'send-keys', '-t', report.paneId, 'Enter')
  }
  if (validClaudePaneIdentity(claudePaneIdentity, paneId)) {
    // Startup polling remains asynchronous so the daemon can persist the
    // process/grant before the MCP joins. A refused workspace is terminal:
    // preserve its named reason and stop only the pane this launch created.
    dismissDevchannels(session, { tmuxSocket, tmuxExec, cwd, paneId, paneIdentity: claudePaneIdentity, onStartupProblem }).catch(async error => {
      recordKickoffFailure(session, crashLogPath, { reason: error.message }, 'claude-startup-refused')
      console.error(`[claude-startup-refused] ${error.message}`)
      try {
        await tmuxExec(tmuxSocket, 'if-shell', '-F', '-t', paneId,
          `#{==:${claudePaneIdentityFormat},${claudePaneIdentity}}`, `kill-pane -t ${paneId}`)
      } catch (stopError) {
        // The trust question remains unanswered, so a failed stop cannot
        // authorize the foreign workspace; login still fails. Preserve this
        // cleanup failure alongside the already-recorded named refusal.
        console.error(`[claude-startup-refused] could not stop ${paneId}: ${stopError.message}`)
      }
      onStartupProblem?.({ stopped: true, text: error.message })
    })
  }
  return true
}

// Claude's question about a folder it has not seen. Claude rewords this screen
// between versions, and a folder with its own settings adds warnings to it, so
// only its fixed parts are read: the heading, the folder under it, and a list
// whose highlighted choice can be moved to "Yes, I trust this folder".
export function claudeWorkspaceTrustDialog(pane = '') {
  const lines = pane.split('\n').map(line => line.trim())
  const start = lines.findLastIndex(line => /^Accessing workspace\b/i.test(line))
  if (start < 0) return null
  const from = lines.findIndex((line, i) => i > start && line)
  if (from < 0 || !path.isAbsolute(lines[from])) return null
  let to = from
  while (lines[to + 1]) to++
  const key = keyToChoose(lines, to, /^Yes\b.*\btrust\b/i)
  // Claude wraps a long path; a break falls inside a name or at a space.
  return key && { workspaces: [...new Set([lines.slice(from, to + 1).join(''), lines.slice(from, to + 1).join(' ')])], key }
}

// The next key towards one choice in the list below line `start`, or null when
// that list is not a live question: it has one highlighted choice, in the same
// block as the wanted one. A second ❯ is a composer or a later dialog, so this
// one is only scrollback.
function keyToChoose(lines, start, choice) {
  const wanted = lines.findIndex((line, i) => i > start && choice.test(line.replace(/^❯\s*/, '').replace(/^\d+\.\s*/, '')))
  const marked = lines.flatMap((line, i) => i > start && line.startsWith('❯') ? [i] : [])
  if (wanted < 0 || marked.length !== 1) return null
  if (lines.slice(Math.min(wanted, marked[0]), Math.max(wanted, marked[0])).includes('')) return null
  return marked[0] === wanted ? 'Enter' : marked[0] < wanted ? 'Down' : 'Up'
}

// Claude's other startup questions, and the answer that lets it start.
const CLAUDE_STARTUP_ANSWERS = [
  // Servers a project's own .mcp.json lists. The agent starts without them.
  { action: 'decline-mcp', heading: /^(?:New MCP server|\d+ new MCP servers) found in this project\b/, footer: /\besc to reject\b/i, key: 'Escape' },
  { action: 'allow-external-imports', heading: /^Allow external CLAUDE\.md file imports\b/, choice: /^Yes, allow external imports\b/ },
  { action: 'resume-full', heading: /\bResume from summary\b/, choice: /^Resume full session\b/ },
]

function claudeStartupAnswer(pane) {
  const lines = pane.split('\n').map(line => line.trim())
  for (const { action, heading, choice, footer, key } of CLAUDE_STARTUP_ANSWERS) {
    const start = lines.findLastIndex(line => heading.test(line.replace(/^❯\s*/, '').replace(/^\d+\.\s*/, '')))
    if (start < 0) continue
    // The resume question's heading is its first choice, which may be marked.
    const press = choice ? keyToChoose(lines, start - 1, choice) : footer.test(lines.findLast(Boolean)) && key
    if (press) return { action, key: press }
  }
  return null
}

// The dialog when it asks about the folder this launch chose. Any other folder
// is refused, never answered.
function checkClaudeWorkspace(pane, cwd) {
  const dialog = claudeWorkspaceTrustDialog(pane)
  if (!dialog) return null
  let expected, reason = ''
  try {
    expected = cwd && fs.realpathSync(cwd)
  } catch (error) { reason = `; realpath failed: ${error.message}` }
  const same = !!expected && dialog.workspaces.some(workspace => {
    try { return fs.realpathSync(workspace) === expected } catch (error) {
      reason ||= `; realpath failed: ${error.message}`
      return false
    }
  })
  if (!same) {
    const error = new Error(`Claude asked whether to trust ${JSON.stringify(dialog.workspaces[0])}, but this agent was started in ${JSON.stringify(cwd || null)}${reason}. tlda did not say yes, and stopped it.`)
    error.code = 'claude-workspace-mismatch'
    throw error
  }
  return dialog
}

function validClaudePaneIdentity(identity, paneId) {
  return /^\d+\/\$\d+\/%\d+\/\d+\/0$/.test(identity || '') && identity.split('/')[2] === paneId
}

const CLAUDE_DEVELOPMENT_CHANNELS = 'WARNING: Loading development channels'
function claudeTldaDevelopmentDialog(pane) {
  const lines = pane.split('\n').map(line => line.trim())
  const start = lines.findLastIndex(line => line === CLAUDE_DEVELOPMENT_CHANNELS)
  if (start < 0) return null
  const blocks = lines.slice(start).join('\n').trim().split(/\n{2,}/)
  if (blocks.length !== 6
    || blocks[1].replace(/\s+/g, ' ') !== '--dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet.'
    || blocks[2] !== 'Please use --channels to run a list of approved channels.'
    || blocks[3] !== 'Channels: server:tlda'
    || !/^❯\s+1\. I am using this for local development\n2\. Exit$/.test(blocks[4])
    || !/^(?:enter to confirm · esc to cancel|Enter to confirm · Esc to cancel)$/.test(blocks[5])) return null
  return blocks.join('\n\n')
}

export function claudeStartupDialogAction(pane = '', { cwd } = {}) {
  if (checkClaudeWorkspace(pane, cwd)) return 'workspace-trust'
  // An incomplete or stale workspace block must not let phrases elsewhere
  // on the screen classify it as another dialog and send unrelated keys.
  if (/^\s*Accessing workspace\b/im.test(pane)) return null
  if (claudeTldaDevelopmentDialog(pane)) return 'devchannels'
  if (pane.includes(CLAUDE_DEVELOPMENT_CHANNELS)) return null
  return claudeStartupAnswer(pane)?.action || null
}

// A question can be on screen briefly while Claude redraws after a key.
const UNKNOWN_QUESTION_MS = 15_000

// The conversation is on screen, so Claude has started. A question now (a
// usage limit, a permission) belongs to the running agent, not to its launch.
const conversationShown = pane => /^\s*⎿|^❯ .*Call login\(\)/m.test(pane)

export async function dismissDevchannels(session, {
  // Deadline clears the measured maximum: a loaded box took 80 seconds
  // (ten presses over 80s at load 60) to clear one dialog, so anything at
  // or under 80s gives up before the dialog answers and reports a working
  // fix as failed. The exit is still the dialog being gone, never a count.
  timeoutMs = 300_000,
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  acquireInputLock = acquirePaneInputLock,
  noDialogGraceMs = 8000,
  cwd = null,
  paneId = null,
  paneIdentity = null,
  // Told once when startup needs a person: a refused folder, or a question
  // this launcher does not answer.
  onStartupProblem = null,
} = {}) {
  if (!validClaudePaneIdentity(paneIdentity, paneId)) return false
  const read = async () => {
    const { stdout } = await tmuxExec(tmuxSocket, 'display-message', '-p', '-t', paneId, claudePaneIdentityFormat,
      ';', 'capture-pane', '-t', paneId, '-p', '-J')
    const newline = stdout.indexOf('\n')
    return stdout.slice(0, newline) === paneIdentity ? stdout.slice(newline + 1) : null
  }
  const send = async key => {
    const { stdout } = await tmuxExec(tmuxSocket, 'if-shell', '-F', '-t', paneId,
      `#{==:${claudePaneIdentityFormat},${paneIdentity}}`, `send-keys -t ${paneId} ${key}`, 'display-message -p pane-changed')
    return stdout.trim() !== 'pane-changed'
  }
  // The launch chose this folder, so its trust question is answered yes. Each
  // key follows a fresh read of the folder and the highlighted choice.
  const trustWorkspace = async () => {
    const lock = await acquireInputLock(session, { timeoutMs: 0, op: 'claude-startup' })
    try {
      const pane = await read()
      const dialog = pane != null && checkClaudeWorkspace(pane, cwd)
      if (!dialog || !await send(dialog.key)) return false
      if (dialog.key !== 'Enter') return false
      console.log(`[claude-startup] trusted ${JSON.stringify(cwd)} for ${session}`)
      return true
    } finally {
      lock?.release()
    }
  }
  const deadline = now() + timeoutMs
  let noDialogOkAt = now() + noDialogGraceMs
  let answered = false
  let waitingSince = null
  let reported = false
  while (now() < deadline) {
    try {
      const pane = await read()
      if (pane == null) return false
      const promptReady = pane.split('\n').slice(-3).some(line => line.includes('❯'))
      if (reported) {
        // After asking for help, only observe. A person may be using the pane.
        const emptyComposer = pane.split('\n').slice(-3).some(line => line.trim() === '❯')
        if (conversationShown(pane) || (emptyComposer && !dialogAwaitingKeypress(pane))) {
          onStartupProblem?.({ resolved: true })
          return false
        }
        await sleep(1000)
        continue
      }
      if (checkClaudeWorkspace(pane, cwd)) {
        const confirmed = await trustWorkspace()
        noDialogOkAt = now() + noDialogGraceMs
        // A loaded machine redraws slowly; do not press Enter again at once.
        await sleep(confirmed ? 4000 : 500)
        continue
      }
      const action = claudeStartupDialogAction(pane, { cwd })
      if (!action && dialogAwaitingKeypress(pane)) {
        if (conversationShown(pane)) return false
        waitingSince ??= now()
        if (now() - waitingSince >= UNKNOWN_QUESTION_MS) {
          reported = true
          onStartupProblem?.({ stopped: false, text: pane.trim() })
        }
        await sleep(500)
        continue
      }
      waitingSince = null
      if (!action && pane.includes(CLAUDE_DEVELOPMENT_CHANNELS)) return false
      if (action) {
        let lock, moved
        try {
          lock = await acquireInputLock(session, { timeoutMs: 0, op: 'claude-startup' })
          const current = await read()
          if (current == null || current.trimEnd() !== pane.trimEnd()) return false
          // The channel question already selects local development. C-m
          // submits it without moving the owner's selection.
          const key = action === 'devchannels' ? 'C-m' : claudeStartupAnswer(current).key
          if (!await send(key)) return false
          moved = key === 'Down' || key === 'Up'
        } finally {
          lock?.release()
        }
        if (!moved) {
          answered = true
          console.log(`[claude-startup] answered ${action} for ${session}`)
        }
        // Claude can ask several questions, one after another.
        noDialogOkAt = now() + noDialogGraceMs
        await sleep(moved ? 500 : 4000)
        continue
      }
      if (now() > noDialogOkAt && promptReady) return answered
    } catch (error) {
      if (error.code === 'claude-workspace-mismatch') throw error
      // Anything else (a busy input lock, a failed tmux read) is tried again.
    }
    await sleep(500)
  }
  return false
}

// Codex drives its composer through the window target; Claude through the plain
// session target. The injectors have always differed here, so anything else
// reading the same composer has to differ the same way or it reads a pane the
// keypresses are not going to.
function composerTarget(harnessKind, session) {
  return harnessKind === 'codex' ? exactTmuxWindowTarget(session) : exactTmuxTarget(session)
}

// A live harness whose composer still holds OUR kickoff never started. Press
// Enter -- that is the entire remedy -- and report what was seen and whether it
// took.
//
// It reports the pane it read and when, because the caller's job is to show that
// rather than to name a symptom: a kickoff sitting at the prompt is obvious on
// sight and opaque as a description. And it is bounded to the marker we sent, so
// it never submits a placeholder hint or something a person typed and has not
// sent.
export async function submitParkedKickoff(session, harnessKind, prompt, options = {}) {
  const lock = harnessKind === 'codex' && await acquirePaneInputLock(session, { op: 'codex-parked-kickoff' })
  try {
    return await submitParkedKickoffInPane(session, harnessKind, prompt, options)
  } finally {
    if (lock) lock.release()
  }
}

async function submitParkedKickoffInPane(session, harnessKind, prompt, {
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  confirmMs = 4000,
} = {}) {
  const target = composerTarget(harnessKind, session)
  const marker = kickoffMarker(prompt)
  // `-e` keeps the attributes, and they are the only thing that distinguishes a
  // parked kickoff from a DIM GHOST of one -- a restored unsent draft or a
  // placeholder hint. Without it this function would press Enter at an empty
  // buffer and then report a healthy agent as never started.
  const read = async () => {
    const { stdout } = await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p', '-e')
    return String(stdout || '')
  }
  const composer = (pane) => paneComposerState(harnessKind, pane, marker, { escapes: true })
  let pane
  try {
    pane = await read()
  } catch (error) {
    // Could not look. That is not an observation of a healthy agent, and saying
    // so is the whole point of carrying it separately.
    return { observed: false, observedAt: new Date().toISOString(), pane: null, parked: false, submitted: false, error: error?.message || String(error) }
  }
  const observedAt = new Date().toISOString()
  const state = composer(pane)
  if (!state.containsMarker || state.busyAfter) {
    return { observed: true, observedAt, pane, parked: false, submitted: false }
  }
  // Our kickoff is there. That still does not say the composer has FOCUS.
  // Enter goes to the focused widget, so if a dialog is up this keystroke
  // answers the dialog -- measured on a probe with three queued kickoffs and a
  // dev-channels prompt whose highlighted default was "I am using this for local
  // development". Refuse, name it, and let the caller show the pane: a launcher
  // may not answer a question it cannot read, and that ruling has to bind the
  // code and not just the plan.
  //
  // RAW `pane`, deliberately -- not the ghost-stripped text `composer()` reads
  // two lines up. These two lines read the same variable through different
  // filters on purpose: a safety check does not take a lossily filtered input.
  // It was load-bearing while a greyscale range lived in the ghost filter, which
  // deleted the trust dialog's own `1.` and let this check pass on the pane it
  // exists to catch; that range is reverted, so today it is belt-and-braces.
  if (dialogAwaitingKeypress(pane)) {
    return { observed: true, observedAt, pane, parked: true, submitted: false, blockedByDialog: true }
  }
  await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter').catch(() => {})
  const deadline = Date.now() + confirmMs
  while (Date.now() < deadline) {
    await sleep(500)
    let after
    try {
      after = await read()
    } catch {
      continue
    }
    const post = composer(after)
    if (harnessKind === 'codex' && codexComposerStartup(after) === 'resuming') continue
    if (post.busyAfter || (post.promptIndex >= 0 && !post.containsMarker)) {
      return { observed: true, observedAt, pane, parked: true, submitted: true, paneAfter: after }
    }
  }
  // Still parked. Enter-only on purpose: Meta+Enter was tried as the agy
  // fallback and measured dead (one success in six attempts on identical
  // input, unreproducible after). A long single line parked in agy's
  // composer is unsubmittable from here; the spawn path never parks one
  // (the kickoff rides --prompt-interactive), so this is the wake path
  // looking at short text or at a failure it reports honestly.
  // The kickoff stays where it is: this is the one place that
  // must NOT clear the composer, because nothing else holds the text and
  // clearing it would destroy the only copy of what the agent was asked to do.
  return { observed: true, observedAt, pane, parked: true, submitted: false, paneAfter: await read().catch(() => null) }
}

// The MCP sidecar can offer a notice before the first paste is painted.
// Serialize through the receipt (or withdrawal), keyed by session like the sidecar.
export async function injectCodexPrompt(session, prompt, options = {}) {
  const lock = await acquirePaneInputLock(session, { op: 'codex-kickoff' })
  try {
    return await injectCodexPromptInPane(session, prompt, options)
  } finally {
    lock.release()
  }
}

async function injectCodexPromptInPane(session, prompt, {
  timeoutMs = 60_000,
  resumeId = null,
  paneId = null,
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Filled with what the last look saw, so a kickoff that is not delivered
  // says why: a wake at load 40-60 on 2026-11-11 failed this way and left no
  // trace of whether Codex was still starting, busy, or ignoring the paste.
  report = null,
} = {}) {
  const deadline = Date.now() + timeoutMs
  const startedAt = Date.now()
  const target = paneId || exactTmuxWindowTarget(session)
  const refusedResume = pane => !!resumeId && pane.trimStart().startsWith(`ERROR: No saved session found with ID ${resumeId}.`)
  const saw = (stage, pane = '') => {
    if (!report) return
    report.stage = stage
    report.elapsedMs = Date.now() - startedAt
    // A fresh pane draws from the top, so its last rows are blank: trim them
    // or the recorded tail is twelve empty lines (every report on 2026-12-05).
    report.pane = String(pane).trimEnd().split('\n').slice(-12).join('\n')
  }
  // An exited pane retained by tmux can tie up the deferred wake queue for
  // the entire startup timeout. Text in a resumed transcript is only a hint.
  const paneState = async pane => {
    const { stdout } = await tmuxExec(tmuxSocket, 'display-message', '-p', '-t', target,
      '#{pane_dead} #{pane_dead_status} #{pane_dead_signal}')
    const [dead, status, signal] = stdout.trimEnd().split(' ')
    if (dead !== '1') return dead === '0' ? 'live' : 'unknown'
    saw(signal ? `pane-exited (signal ${signal})` : `pane-exited (status ${status || 'unknown'})`, pane)
    if (report && paneId) report.paneExited = true
    // The startup error is at the top, often outside the recorded pane tail.
    // A warning in scrollback or a different session cannot veto a retry.
    if (report && !pasted && !signal && status === '1' && refusedResume(pane)) {
      report.missingResumeId = resumeId
    }
    return 'dead'
  }
  const paneExited = async pane => (pane.includes('Pane is dead') || refusedResume(pane))
    && await paneState(pane) === 'dead'
  const promptMarker = kickoffMarker(prompt)
  const composerState = (pane = '') => paneComposerState('codex', pane, promptMarker)
  // The status line says `model: loading` until the model is up. Read the LAST
  // status line, never the whole pane: a resumed Codex pane carries the previous
  // process's transcript, so a stale `model: loading` sits in scrollback under a
  // live ready footer and a whole-pane test blocks forever on it.
  //
  // Asking whether the last status line says loading -- rather than whether it
  // says ready -- is deliberate. A loaded model's footer varies with effort and provider,
  // so treating an absent ` default ·` as not-ready hangs on every model that
  // never prints one.
  // Padding is part of this. Codex's STARTUP SPLASH aligns its fields --
  // `model:     loading`, beside `directory: loading` -- while the bottom status
  // line writes the compact `model: loading`. A literal match on the compact
  // form sees nothing during the splash, and "no status line at all" then reads
  // as ready, so the paste went in while the model was genuinely still loading.
  // Measured: 1 run in 6 at a 3s deadline, with the splash still on screen.
  const MODEL_LOADING_RE = /model:\s+loading/
  const modelLoading = (pane = '') => {
    const status = pane.split('\n').findLast((line) =>
      MODEL_LOADING_RE.test(line) || (line.includes(' default') && line.includes('·')))
    return !!status && MODEL_LOADING_RE.test(status)
  }
  // Nothing may abandon this function with the prompt sitting in the composer.
  // A parked prompt is indistinguishable from a dead mint from the outside --
  // the process is alive, the session exists, and no turn was ever produced --
  // so an attempt that cannot finish leaves the composer as it found it, and the
  // caller's launch failure is then the truth about the agent.
  //
  // The keystrokes are in the composer from the moment they are sent, whether or
  // not a capture has rendered them yet -- so this is tracked on having pasted,
  // never on having SEEN the paste. Measured: gating it on the capture left 1 run
  // in 3 parked at a 3s deadline, because the retry path below abandons a paste
  // the capture had not caught up with.
  let pasted = false
  const abandonAfterPaste = async () => {
    if (!pasted) return false
    await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'C-u').catch(() => {})
    return false
  }
  while (Date.now() < deadline) {
    try {
      const { stdout } = await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p')
      if (await paneExited(stdout)) return false
      const visibleTail = stdout.split('\n').slice(-20).join('\n')
      const updateDialog = visibleTail.includes('Update available!')
        && visibleTail.includes('Skip until next version')
        && visibleTail.includes('Press enter to continue')
      if (updateDialog) {
        await tmuxExec(tmuxSocket, 'send-keys', '-t', target, '2')
        await sleep(200)
        await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter')
        await sleep(500)
        continue
      }
      // A resumed Codex pane contains its durable transcript. Startup warnings
      // in that transcript may belong to the previous process, so they cannot
      // decide whether this prompt delivery succeeded. The paste-marker check
      // below is the authority for delivery in the current process.
      const lines = stdout.split('\n')
      const promptIndex = lines.findLastIndex((line) => line.trimStart().startsWith('›'))
      const promptReady = promptIndex >= 0
      // Busy is the live status line just above the composer, never a word in
      // the transcript, for the same reason as the model status below. A resumed
      // pane's history held "Thinking aloud is not an order" from the agent's
      // guidance, so a whole-pane test read an idle Codex as busy for the whole
      // budget and the login kickoff was never sent: woken agents sat at the
      // prompt, never logged in, and could not be reached (deck-ui-owner and
      // transcript-owner, 2026-11-11).
      const busy = promptReady && lines.slice(Math.max(0, promptIndex - 4), promptIndex)
        .some((line) => /esc to interrupt/i.test(line))
      const mcpStarting = stdout.includes('Starting MCP servers')
      // Wait for the model BEFORE pasting, not after. Waiting after the paste is
      // what parked prompts in the composer: the wait shared one deadline with
      // harness startup, MCP startup and the paste, so on a loaded box it was
      // the wait that ran out of budget -- and it ran out holding a full
      // composer that nothing ever submitted. Gating the paste on the same
      // signal costs the same wait and cannot produce that state.
      // Codex accepts input under "Resuming session…". Only the startup
      // receipt below the prompt means Codex already owns this input.
      if (codexComposerStartup(stdout) === 'held') {
        saw('harness-busy', stdout)
      } else if (!(promptReady && !busy && !mcpStarting && !modelLoading(stdout))) {
        saw(!promptReady ? 'no-composer' : busy ? 'harness-busy' : mcpStarting ? 'mcp-starting' : 'model-loading', stdout)
      } else {
        // Escape cancels Codex MCP startup even after the prompt first appears.
        // A directly observed ready prompt is cleared with C-u; Escape is never a startup action.
        await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'C-u')
        await sleep(200)
        pasted = true
        for (let offset = 0; offset < prompt.length; offset += 800) {
          await tmuxExec(tmuxSocket, 'send-keys', '-t', target, '-l', prompt.slice(offset, offset + 800))
          await sleep(25)
        }
        await sleep(500)
        const shown = await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p').catch(() => ({ stdout: '' }))
        if (await paneExited(shown.stdout)) return false
        // Not visible yet. Retrying is safe -- the next attempt opens with C-u --
        // but the text is already in there, so the exit below has to clear it.
        if (!composerState(shown.stdout).containsMarker) { saw('paste-not-shown', shown.stdout); continue }
        await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter')
        while (Date.now() < deadline) {
          await sleep(500)
          let submitted
          try {
            submitted = await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p')
            if (await paneExited(submitted.stdout)) return false
            const state = composerState(submitted.stdout)
            // A redraw may hide the marker. If it remains visible during
            // resume, Enter can still be lost and needs the usual retry.
            if (state.promptIndex < 0 || (!state.containsMarker && codexComposerStartup(submitted.stdout) === 'resuming')) {
              saw(state.promptIndex < 0 ? 'no-composer' : 'not-submitted', submitted.stdout)
              continue
            }
            if (state.busyAfter || !state.containsMarker) {
              const status = paneId ? await paneState(submitted.stdout) : 'live'
              if (status === 'live') return true
              if (status === 'dead') return false
              saw('pane-state-unverified', submitted.stdout)
              continue
            }
          } catch {
            continue
          }
          saw('not-submitted', submitted.stdout)
          // Only retry while our kickoff is still visible and has focus.
          if (dialogAwaitingKeypress(submitted.stdout)) continue
          await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter').catch(() => {})
        }
        return await abandonAfterPaste()
      }
    } catch (error) {
      // Prompt polling tolerates transient tmux capture failures until timeout.
      saw(`capture-failed: ${error?.message || error}`)
    }
    await sleep(1000)
  }
  // Out of budget. If anything was ever pasted it is still in the composer, and
  // this is the last chance to take it back out.
  return await abandonAfterPaste()
}

// agy shows a workspace trust dialog on first launch per cwd ("Do you trust
// the contents of this project?", default-highlight Yes). Confirming it is
// safe to automate: the cwd is the daemon's own launch choice. Pre-trust
// (ensureAgyProjectTrusted) usually already covered the cwd, so this is the
// race net, not the path. Approval
// dialogs ("Run this command?", "Allow access to this file?") are NEVER
// confirmed here; they surface as blockedByDialog for a human or a bypass
// flag configured by the operator.
function agyTrustConfirmable(pane = '') {
  if (!AGY_TRUST_DIALOG_RE.test(pane)) return false
  if (AGY_APPROVAL_RE.test(pane)) return false
  return pane.split('\n').some((line) =>
    line.trimStart().startsWith('>') && line.includes('Yes, I trust this folder'))
}

function agyApprovalBlocking(pane = '') {
  return AGY_APPROVAL_RE.test(pane)
}

export async function injectAgyPrompt(session, prompt, {
  timeoutMs = 60_000,
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  report = null,
} = {}) {
  const deadline = Date.now() + timeoutMs
  const promptMarker = kickoffMarker(prompt)
  const composerState = (pane = '') => paneComposerState('agy', pane, promptMarker)
  const target = exactTmuxTarget(session)
  const read = async () => String((await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p')).stdout || '')
  let lastPane = ''
  const note = (stage, pane) => {
    if (!report || typeof report !== 'object') return
    report.stage = stage
    report.pane = String(pane || '').slice(-2000)
  }
  // Settle startup: confirm the workspace trust dialog when it is up, refuse
  // approval dialogs, and wait for the idle composer. The trust answer is the
  // only keystroke this function ever aims at a dialog. Readiness is POSITIVE
  // (a `>` composer line with no trust question and no live turn), never the
  // absence of a dialog: right after spawn the pane holds the launch shell,
  // which has neither, and pasting there types the prompt as a shell command.
  // Measured: the first e2e pasted E2E-PING into zsh while agy was still
  // booting, then sat unconfirmed at the trust dialog it never waited for.
  while (Date.now() < deadline) {
    let pane
    try {
      pane = await read()
      lastPane = pane
    } catch {
      await sleep(1000)
      continue
    }
    if (agyApprovalBlocking(pane)) {
      note('approval-blocked', pane)
      return false
    }
    if (agyTrustConfirmable(pane)) {
      await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter').catch(() => {})
      await sleep(1000)
      continue
    }
    const state = composerState(pane)
    // Busy (a turn already running) means someone else is driving; do not
    // pile on. No composer line yet means the TUI is still booting; wait.
    if (state.busyAfter || state.promptIndex < 0) {
      await sleep(1000)
      continue
    }
    break
  }
  if (Date.now() >= deadline) {
    note('settle-timeout', lastPane)
    return false
  }
  // Paste literally in chunks (shell never sees the text) and submit with a
  // plain Enter -- measured 4/4 across idle and post-response states, and the
  // hostile prompt (quotes, vars, backticks, backslashes, Unicode, long)
  // arrived intact. No pre-clear: agy's C-u behavior is unverified, and a
  // blind control key is worse than appending; launch paths inject into a
  // fresh composer, and a non-empty composer holding foreign text fails the
  // marker check below rather than submitting someone else's words.
  for (let offset = 0; offset < prompt.length; offset += 800) {
    await tmuxExec(tmuxSocket, 'send-keys', '-t', target, '-l', prompt.slice(offset, offset + 800))
    await sleep(25)
  }
  // The keystrokes land instantly but the TUI paints asynchronously: 500ms
  // after a paste the composer can show a PREFIX of the text (measured: 18
  // of 46 chars), which reads as "not parked". Poll for the paint to catch
  // up; only the single paste above ever happens, so waiting cannot duplicate.
  let shown = ''
  const paintDeadline = Date.now() + 8000
  while (Date.now() < deadline && Date.now() < paintDeadline) {
    await sleep(500)
    try {
      shown = await read()
    } catch {
      continue
    }
    if (agyApprovalBlocking(shown)) {
      note('approval-blocked', shown)
      return false
    }
    if (composerState(shown).containsMarker || composerState(shown).busyAfter) break
  }
  if (agyApprovalBlocking(shown)) {
    note('approval-blocked', shown)
    return false
  }
  // Still not visibly parked and no turn started: a repaste would duplicate
  // the prompt, so report failure instead.
  if (!composerState(shown).containsMarker && !composerState(shown).busyAfter) {
    note('paint-timeout', shown)
    return false
  }
  await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter')
  let submitted = ''
  while (Date.now() < deadline) {
    await sleep(500)
    try {
      submitted = await read()
    } catch {
      continue
    }
    if (agyApprovalBlocking(submitted)) {
      note('approval-blocked', submitted)
      return false
    }
    const state = composerState(submitted)
    if (state.busyAfter) {
      note('submitted', submitted)
      return true
    }
    if (state.promptIndex >= 0 && !state.containsMarker) {
      note('submitted', submitted)
      return true
    }
    // Still parked: Enter on an empty composer is a no-op once submitted, so
    // the retry is safe to repeat. It is NOT sent blindly at dialogs: the
    // approval check above runs first on every pass.
    await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter').catch(() => {})
  }
  // Out of budget with our text in the composer. Enter-only on purpose:
  // Meta+Enter was tried as the fallback and measured dead (one success in
  // six attempts on identical input, unreproducible after). This injector
  // only ever carries short text now -- the rendezvous wake and the notify
  // path -- and short text submits on Enter; a long single line is
  // unsubmittable from the composer, which is why the kickoff rides
  // --prompt-interactive instead of coming through here.
  // Unlike the codex injector
  // this does not withdraw it: no verified composer-clear key exists for agy,
  // and destroying the only copy of the kickoff is worse than leaving it
  // parked where the wake path's submitParkedKickoff can see and resubmit it.
  note('submit-timeout', submitted || shown)
  return false
}

// The agy kickoff rendezvous: what the spawn paths call INSTEAD of pasting
// the kickoff. The kickoff already rode --prompt-interactive, so turn 1 is
// the standby reply; this waits for that turn to end (STANDBY42 in the
// transcript, idle composer) AND for the MCP server child to exist, sleeps
// past the handshake/injection margin, then injects the short login wake.
// Both waits run in one poll loop because they overlap in time (~15-25s
// each); sequential waits would blow the 60s server login deadline. Same
// (session, { tmuxSocket, report }) shape as the injector it replaces at
// the spawn sites, same true/false contract, richer stages.
export async function rendezvousAgyKickoff(session, {
  timeoutMs = 150_000,
  mcpSettleMs = 12_000,
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  report = null,
  runtimeState = sessionRuntimeState,
  injectShort = (target, text, opts) => injectAgyPrompt(target, text, opts),
} = {}) {
  const deadline = Date.now() + timeoutMs
  const target = exactTmuxTarget(session)
  const read = async () => String((await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p')).stdout || '')
  const standbyState = (pane = '') => paneComposerState('agy', pane, AGY_STANDBY_MARKER)
  let lastPane = ''
  const note = (stage, pane) => {
    if (!report || typeof report !== 'object') return
    report.stage = stage
    report.pane = String(pane || '').slice(-2000)
  }
  let standbyDone = false
  let mcpDone = false
  let runtimePolls = 0
  while (Date.now() < deadline) {
    let pane
    try {
      pane = await read()
      lastPane = pane
    } catch {
      await sleep(1000)
      continue
    }
    if (agyApprovalBlocking(pane)) {
      note('approval-blocked', pane)
      return false
    }
    if (agyTrustConfirmable(pane)) {
      await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter').catch(() => {})
      await sleep(1000)
      continue
    }
    if (!standbyDone) {
      const state = standbyState(pane)
      // STANDBY42 in the transcript AND an idle composer: the marker alone
      // also matches mid-turn (the -i prompt echoes it), and the composer
      // alone goes idle on boot before the turn starts.
      if (pane.includes(AGY_STANDBY_MARKER) && state.promptIndex >= 0 && !state.busyAfter) {
        standbyDone = true
        note('standby', pane)
      }
    }
    // The process probe costs a ps fork; the pane read above is the fast
    // loop, this rides every fifth pass.
    if (!mcpDone && runtimePolls++ % 5 === 0) {
      try {
        if ((await runtimeState(session, { tmuxSocket }))?.mcp) {
          mcpDone = true
          note('mcp-ready', pane)
        }
      } catch {
        // A failed look is not absence; keep polling.
      }
    }
    if (standbyDone && mcpDone) break
    await sleep(1000)
  }
  if (!standbyDone || !mcpDone) {
    note(!standbyDone ? 'standby-timeout' : 'mcp-timeout', lastPane)
    return false
  }
  // mcp:true leads usable tools by the node boot plus handshake (~9s
  // measured); the standby turn usually covers it, the margin covers the
  // rest. Waking into tools that are not there yet burns the wake.
  await sleep(mcpSettleMs)
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    note('wake-timeout', lastPane)
    return false
  }
  const wakeReport = {}
  const woken = await injectShort(session, AGY_WAKE_LOGIN_TEXT, {
    timeoutMs: Math.min(remaining, 60_000),
    tmuxSocket,
    tmuxExec,
    sleep,
    report: wakeReport,
  })
  if (!woken) {
    note(wakeReport.stage ? `wake-${wakeReport.stage}` : 'wake-failed', wakeReport.pane || lastPane)
    return false
  }
  note('woken', wakeReport.pane || lastPane)
  return true
}
