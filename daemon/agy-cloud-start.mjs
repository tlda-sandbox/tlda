import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { isAgyCloudSessionId } from '../shared/cloud-session-identity.mjs'
import { AGY_CLOUD_MODELS } from '../shared/agy-cloud-model.mjs'

const allowedFields = new Set(['projectId', 'workspaceId', 'conversationId', 'model'])
const activeStates = new Set(['working', 'tool_use'])
const canonicalUuid = value => isAgyCloudSessionId(value) && value === value.toLowerCase()
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
const refused = reason => ({ state: 'refused', reason })
const unknown = reason => ({ state: 'unknown', reason })
const root = fileURLToPath(new URL('../', import.meta.url))

// AGY invokes the status command locally with JSON on stdin. Persist only
// the provider ID and the state needed to release this particular client.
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

async function conversationReadyForRelease(file, resuming) {
  let contents
  try { contents = await readFile(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const observations = contents.split('\n').slice(0, -1).map(line => JSON.parse(line))
  const last = observations.at(-1)
  if (!last?.id) return null
  if (resuming && activeStates.has(last.state)) return last.id
  if (last.state !== 'idle') return null
  return observations.some(({ id, state }) => id === last.id && activeStates.has(state)) ? last.id : null
}

function nativeResumeIdFromExit(output) {
  const prefix = 'agy --remote-agent --conversation='
  const last = stripVTControlCharacters(output).trim().split(/\r?\n/).at(-1)?.trim()
  const id = last?.startsWith(prefix) ? last.slice(prefix.length) : null
  return canonicalUuid(id) ? id : null
}

function readApprovedProjectId(configDir) {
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
    const id = stat.size <= 38 ? readFileSync(fd, 'utf8').replace(/\r?\n$/, '') : ''
    if (id.length !== 36 || !canonicalUuid(id)) throw new Error(`${file} must contain one lowercase project UUID`)
    return id
  } finally {
    closeSync(fd)
  }
}

function createAgyCloudStarter({ approvedProjectId, env = process.env, spawnClient }) {
  const activeWorkspaces = new Set()
  return async params => {
    if (!approvedProjectId) return refused('launcher-disabled')
    if (!params || typeof params !== 'object' || Array.isArray(params) ||
        Object.keys(params).some(key => !allowedFields.has(key))) return refused('invalid-launch-request')
    const { projectId, workspaceId, conversationId, model } = params
    if (!canonicalUuid(projectId) || !canonicalUuid(workspaceId) ||
        (model !== undefined && !AGY_CLOUD_MODELS.includes(model)) ||
        (conversationId !== undefined && !canonicalUuid(conversationId)) ||
        workspaceId === projectId || conversationId === workspaceId || conversationId === projectId) {
      return refused('invalid-launch-request')
    }
    if (projectId !== approvedProjectId) return refused('project-not-approved')
    if (activeWorkspaces.has(workspaceId)) return refused('workspace-start-in-progress')

    activeWorkspaces.add(workspaceId)
    let dir, client, exit, spawnInvoked = false, releaseRequested = false, closeOutput = ''
    try {
      dir = await mkdtemp(join(tmpdir(), 'tlda-agy-start-'))
      const statusFile = join(dir, 'status.jsonl')
      const command = [process.execPath, fileURLToPath(import.meta.url), statusFile].map(shellQuote).join(' ')
      const cwd = realpathSync(root)
      const settings = JSON.stringify({
        useG1Credits: false,
        trustedWorkspaces: [cwd],
        statusLine: { type: 'command', command, stack_with_default: true },
      })
      const login = conversationId ? 'tlda-fleet call login' : `TLDA_AGY_WORKSPACE_ID=${workspaceId} tlda-fleet call login`
      const prompt = `Run \`${login}\`. If login succeeds, run \`tlda-fleet call inbox\` and handle assigned work there. To send a file, put a Markdown link to its absolute path outside backticks in the chat message and check the sent thread for the attachment.`
      const clientEnv = { TERM: 'xterm-256color' }
      for (const key of ['HOME', 'PATH', 'LANG', 'TMPDIR']) {
        if (env[key]) clientEnv[key] = env[key]
      }
      const spawn = spawnClient ?? (await import('node-pty')).spawn
      // A suffixed model already selects effort. Keep the original flags for older workers.
      const selection = model === undefined ? ['--model', 'gemini-4-neon', '--effort', 'low'] : ['--model', model]
      spawnInvoked = true
      client = spawn('agy', ['--no-server', '--remote-agent', `--project=${projectId}`,
        ...(conversationId ? [`--conversation=${conversationId}`] : []),
        ...selection, '--settings', settings, '--prompt-interactive', prompt],
      { cwd, cols: 256, rows: 40, env: clientEnv })
      client.onData(chunk => {
        if (releaseRequested) closeOutput = (closeOutput + chunk).slice(-16_384)
      })
      client.onExit(result => { exit = result })

      const deadline = Date.now() + 240_000
      while (!exit && Date.now() < deadline) {
        const id = await conversationReadyForRelease(statusFile, Boolean(conversationId))
        if (id === projectId || id === workspaceId || (id && conversationId && id !== conversationId)) {
          return unknown('provider-conversation-mismatch')
        }
        if (id && !exit) {
          // On a fresh start the status line tracks the local conversation.
          // The native exit footer supplies the durable remote resume ID.
          releaseRequested = true
          client.kill('SIGHUP')
          const closing = Date.now() + 5_000
          while (!exit && Date.now() < closing) await delay(100)
          if (exit?.exitCode !== 0 || exit.signal) return unknown('provider-release-unverified')
          const resumeId = nativeResumeIdFromExit(closeOutput)
          if (!resumeId || resumeId === projectId || resumeId === workspaceId ||
              (conversationId && resumeId !== conversationId)) {
            return unknown('provider-release-unverified')
          }
          return { state: 'started', projectId, conversationId: resumeId, verified: true }
        }
        await delay(250)
      }
      return unknown(exit ? 'provider-exited-before-confirmation' : 'provider-turn-unconfirmed')
    } catch (error) {
      // This native error comes from posix_spawnp itself, before there is a child.
      if (!spawnInvoked || (!client && error?.message === 'posix_spawnp failed.')) return refused('client-spawn-failed')
      return unknown('launcher-failed')
    } finally {
      if (client && !exit) {
        try { client.destroy() } catch { /* the launch outcome is already unknown */ }
      }
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
      activeWorkspaces.delete(workspaceId)
    }
  }
}

export function agyCloudStartHandlers({ envName, configDir, log = console, env, spawnClient }) {
  let approvedProjectId
  if (envName === 'testing') {
    try { approvedProjectId = readApprovedProjectId(configDir) } catch (error) {
      log.warn(`AGY testing launcher is disabled because ${error.message}`)
      return { 'agy-cloud-start': () => refused('launcher-disabled') }
    }
  }
  const start = createAgyCloudStarter({ approvedProjectId, env, spawnClient })
  return {
    'agy-cloud-start': ({ type, id, op, operation_id, fleet_operation, ...params }) => start(params),
  }
}
