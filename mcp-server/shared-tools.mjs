#!/usr/bin/env node
/**
 * The tlda tools of all agents on this machine, in one process.
 *
 * Loading the tools takes about 50 MB, and every agent used to load them for
 * itself. Here they are loaded once, and each agent has only the state that is
 * its own (lib/agent-tools.mjs). An agent's client starts tools-relay.pl, which
 * passes lines between it and this process and is all that stays in the agent's
 * fence.
 *
 * This process is outside the fences, so it opens no file for an agent and runs
 * no command (lib/tool-files.mjs). A call that names a file, or might, goes back
 * through the relay to a complete tools process of the agent's own, started in
 * the fence when it is first needed and ended when it has been idle
 * (lib/tool-route.mjs). If this process is not there, the relay becomes that
 * complete process and the agent has its tools as before.
 *
 * The daemon starts it when daemon.yaml has `sharedTools`, and starts it again
 * when it ends (daemon/shared-tools-client.mjs).
 *
 * Frames are lines: one letter, then the rest.
 *   from the relay   h hello (JSON) · i a line of the handshake, again
 *                    c <number>\t<line> from the client · o a line from the
 *                    agent's own process · x that process ended
 *   to the relay     w welcome · n no, run the complete process (reason)
 *                    r <number>\t<line> the answer · m a line for the client
 *                    s start the own process (agent id) · o a line for it
 *                    k end it · e a diagnostic
 */
import { rmSync } from 'node:fs'
import net from 'node:net'
import { compileAgentTools, startAgentTools } from './lib/agent-tools.mjs'
import { answeredHere } from './lib/tool-route.mjs'
import { CONFIG_DIR, getActiveEnvName } from '../shared/config.mjs'
import { prepareToolsSocketDirectory, toolsSocketPath } from '../shared/tools-socket-path.mjs'

const OWN_PROCESS_IDLE_MS = Number(process.env.TLDA_TOOLS_IDLE_MS || 5 * 60_000)
// These answer with a receipt and go on working, or keep a session.
const WORKS_ON_AFTERWARDS = new Set(['view', 'rehearse', 'attend', 'screenshot', 'viewer', 'lean_build'])
const WORKING_IDLE_MS = 30 * 60_000
const OWN_HANDSHAKE = 'tlda-own-process-initialize'

const environment = getActiveEnvName() || 'default'
const log = text => process.stderr.write(`[shared-tools] ${text}\n`)
const textResult = (id, text) => JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } })

// What an agent's tools see of this process's environment: nothing that names
// an agent, and then what its own relay said.
const PASSED_ON = /^(FLEET_|TLDA_|CLAUDE_CONFIG_DIR$|CLAUDE_SESSION$|CLAUDE_CODE_REMOTE$|PWD$|HOME$)/
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLEET_|CLAUDE|CODEX|TMUX|TLDA_TOOLS_)/.test(key)))

function refusalFor(hello) {
  if (hello.env?.FLEET_HARNESS !== 'claude') return `no shared tools for ${hello.env?.FLEET_HARNESS || 'an unnamed harness'}`
  const configDir = hello.env.TLDA_CONFIG_DIR || CONFIG_DIR
  const envName = hello.env.TLDA_ENV || environment
  if (configDir !== CONFIG_DIR || envName !== environment) return `this process serves ${environment} (${CONFIG_DIR}), not ${envName} (${configDir})`
  return null
}

function serve(connection, run) {
  let tools = null
  let hello = null
  let handshake = null // the client's own initialize, to open its second process with
  const answers = new Map() // request id -> the relay's number for it
  const repeated = new Set() // ids whose answer the client has had already
  const own = { state: 'none', waiting: [], calls: new Map(), idle: null, longest: OWN_PROCESS_IDLE_MS }

  const send = frame => { if (!connection.destroyed) connection.write(`${frame}\n`) }
  const tell = text => { for (const line of String(text).split('\n')) if (line.trim()) send(`e${line}`) }
  const answer = (id, line) => {
    const key = JSON.stringify(id)
    if (repeated.delete(key)) return
    const number = answers.get(key)
    answers.delete(key)
    send(number === undefined ? `m${line}` : `r${number}\t${line}`)
  }
  const fromTools = line => {
    const message = JSON.parse(line)
    if (message.id !== undefined && !message.method) answer(message.id, line)
    else send(`m${line}`)
  }

  const endOwn = reason => {
    clearTimeout(own.idle)
    for (const { id, line } of own.calls.values()) {
      if (line) answer(id, textResult(id, `${reason} The call may or may not have been carried out: check before you repeat it.`))
    }
    own.calls.clear()
    own.waiting = []
    own.state = 'none'
    own.longest = OWN_PROCESS_IDLE_MS
  }
  const rest = () => {
    clearTimeout(own.idle)
    if (own.calls.size || own.state !== 'ready') return
    own.idle = setTimeout(() => { send('k'); endOwn('') }, own.longest)
    own.idle.unref()
  }
  const toOwn = (message, line) => {
    clearTimeout(own.idle)
    own.calls.set(JSON.stringify(message.id), { id: message.id, line })
    if (WORKS_ON_AFTERWARDS.has(message.params?.name)) own.longest = WORKING_IDLE_MS
    if (own.state === 'ready') { send(`o${line}`); return }
    own.waiting.push(line)
    if (own.state === 'starting') return
    own.state = 'starting'
    send(`s${tools.agentId() || ''}`)
    send(`o${JSON.stringify({ jsonrpc: '2.0', id: OWN_HANDSHAKE, method: 'initialize', params: handshake })}`)
  }
  const fromOwn = line => {
    let message
    try { message = JSON.parse(line) } catch { tell(`own process: ${line}`); return }
    if (message.id === OWN_HANDSHAKE) {
      own.state = 'ready'
      send(`o${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}`)
      for (const waiting of own.waiting.splice(0)) send(`o${waiting}`)
      return
    }
    if (message.id !== undefined && !message.method) {
      if (!own.calls.delete(JSON.stringify(message.id))) return
      answer(message.id, line)
      rest()
    } else send(`m${line}`)
  }

  const fromClient = (number, line) => {
    const message = JSON.parse(line)
    if (message.method === 'initialize') handshake = message.params
    if (message.id !== undefined && message.method) answers.set(JSON.stringify(message.id), number)
    if (message.method === 'tools/call' && !answeredHere(message.params?.name, message.params?.arguments)) {
      tools.noteRequest()
      toOwn(message, line)
      return
    }
    if (message.method === 'notifications/cancelled' && own.calls.has(JSON.stringify(message.params?.requestId))) {
      send(`o${line}`)
      return
    }
    tools.write(line)
  }

  const start = text => {
    hello = JSON.parse(text)
    const refusal = refusalFor(hello)
    if (refusal) { send(`n${refusal}`); connection.end(); return }
    const given = Object.fromEntries(Object.entries(hello.env).filter(([key]) => PASSED_ON.test(key)))
    tools = startAgentTools(run, {
      env: { ...baseEnv, ...given, TLDA_TOOLS_ROLE: 'shared' },
      cwd: hello.cwd, pid: hello.pid, ppid: hello.ppid, configDir: CONFIG_DIR,
      send: fromTools, tell,
      onExit: () => { connection.end() },
    })
    send('w')
  }
  const again = line => {
    const message = JSON.parse(line)
    if (message.id !== undefined) repeated.add(JSON.stringify(message.id))
    if (message.method === 'initialize') handshake = message.params
    tools.write(line)
    if (message.method === 'notifications/initialized') {
      tools.noteListed()
      if (hello.heard) tools.noteRequest()
    }
  }

  const receive = frame => {
    const rest = frame.slice(1)
    switch (frame[0]) {
      case 'h': if (!tools) start(rest); break
      case 'i': again(rest); break
      case 'c': { const tab = rest.indexOf('\t'); fromClient(rest.slice(0, tab), rest.slice(tab + 1)); break }
      case 'o': fromOwn(rest); break
      case 'x': if (own.state !== 'none') endOwn('The process that opens files for this agent ended.'); break
      default: log(`unknown frame ${JSON.stringify(frame.slice(0, 40))}`)
    }
  }

  let pieces = []
  connection.setEncoding('utf8')
  connection.on('data', text => {
    const parts = text.split('\n')
    while (parts.length > 1) {
      const frame = pieces.length ? pieces.join('') + parts.shift() : parts.shift()
      pieces = []
      if (!frame) continue
      if (!tools && frame[0] !== 'h') continue
      try { receive(frame) } catch (error) {
        log(`${tools?.agentId() || 'an agent'}: a ${frame[0]} frame failed: ${error.stack || error}`)
        tell(`[shared-tools] could not handle a message: ${error.message}`)
      }
    }
    if (parts[0]) pieces.push(parts[0])
  })
  connection.on('error', error => log(`${tools?.agentId() || 'an agent'}: ${error.message}`))
  connection.on('close', () => { clearTimeout(own.idle); tools?.close() })
}

// Nobody reads the log any more: the daemon's part was killed. Going on would
// report the failed write to the same log, and that failure again, for ever.
process.stderr.on('error', () => process.exit(0))
// One agent's tools failing in the background must not end everybody's. This is
// what each agent's own process did with such an error too: report and go on.
process.on('uncaughtException', error => log(`uncaught: ${error?.stack || error}`))
process.on('unhandledRejection', error => log(`unhandled rejection: ${error?.stack || error}`))

const run = await compileAgentTools().catch(error => {
  log(`cannot prepare the tools: ${error.stack || error}`)
  process.exit(1)
})
const socketPath = toolsSocketPath(CONFIG_DIR, environment)
prepareToolsSocketDirectory(socketPath)
// The daemon runs one of these. A socket already there is its predecessor's.
rmSync(socketPath, { force: true })
const server = net.createServer(connection => serve(connection, run))
server.on('error', error => { log(`cannot listen on ${socketPath}: ${error.message}`); process.exit(1) })
server.listen(socketPath, () => {
  log(`ready on ${socketPath} for ${environment}`)
  process.send?.({ ready: true })
})
// Started by the daemon, and ends with it.
process.on('disconnect', () => process.exit(0))
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => process.exit(0))
