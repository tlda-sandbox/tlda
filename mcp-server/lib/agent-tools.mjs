import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire, builtinModules } from 'node:module'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { PANE_INPUT_LOCK_DIR } from '../../shared/pane-input-lock.mjs'
import { EXIT_LOG_PATH } from './process-safety.mjs'
import { guardedChildProcess, guardedFs } from './tool-files.mjs'

const ENTRY = fileURLToPath(new URL('../index.mjs', import.meta.url))
const ROOT = path.resolve(path.dirname(ENTRY), '..')

// The tools (index.mjs and all it imports from this repository) as one
// function. Each call of it is a complete set of their state for one agent, and
// can be collected when that agent has gone, which a module never can. Packages
// are loaded once for all.
export async function compileAgentTools({ entry = ENTRY } = {}) {
  const { build } = await import('esbuild')
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    target: `node${process.versions.node.split('.')[0]}`,
    logLevel: 'silent',
    // `import()` of a package becomes `require` too, which is the agent's own.
    supported: { 'dynamic-import': false },
    plugins: [{
      name: 'where-a-module-is',
      setup(b) {
        b.onLoad({ filter: /\.mjs$/ }, ({ path: file }) => ({
          loader: 'js',
          contents: fs.readFileSync(file, 'utf8')
            .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href))
            .replaceAll('import.meta.dirname', JSON.stringify(path.dirname(file))),
        }))
      },
    }],
  })
  return vm.compileFunction(result.outputFiles[0].text,
    ['module', 'exports', 'require', 'process', 'console', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'],
    { filename: 'agent-tools.js' })
}

const packages = createRequire(ENTRY)

// What one agent's tools take for the process they run in.
function agentProcess({ env, cwd, pid, ppid, stdin, stdout, stderr, onExit }) {
  const own = Object.assign(new EventEmitter(), {
    env, pid, ppid, stdin, stdout, stderr,
    argv: [process.execPath, ENTRY],
    exitCode: undefined,
    cwd: () => cwd,
    chdir: () => { throw new Error('the shared tlda process has no working directory to change') },
    exit: code => onExit(code ?? 0),
    // index.mjs asks whether its client still lives. Nothing else is signalled.
    kill: (target, signal) => {
      if (signal !== 0) throw new Error(`the shared tlda process sends no signals (asked for ${signal} to ${target})`)
      return process.kill(target, 0)
    },
  })
  own.setMaxListeners(0)
  return new Proxy(own, {
    get: (target, key) => {
      if (key in target) return target[key]
      const value = process[key]
      return typeof value === 'function' ? value.bind(process) : value
    },
  })
}

// One agent's tools. `send` gets each line for its client, `tell` what they
// print as a diagnostic; `write` takes each line from the client.
export function startAgentTools(run, { env, cwd, pid, ppid, configDir, send, tell, onExit }) {
  const timers = new Set()
  const databases = new Set()
  let closed = false // no more calls; the connections are being closed
  let ended = false // nothing of this agent runs any more

  const stdin = new PassThrough()
  let pending = ''
  const lines = sink => new Writable({
    decodeStrings: false,
    write(chunk, _encoding, done) { sink(String(chunk)); done() },
  })
  const stdout = lines(text => {
    pending += text
    for (let end; (end = pending.indexOf('\n')) >= 0; pending = pending.slice(end + 1)) send(pending.slice(0, end))
  })
  const stderr = lines(tell)

  const finish = code => {
    if (closed) return
    closed = true
    own.emit('exit', code)
    Promise.resolve(tools.exports.closeFleet?.()).catch(error => tell(`[shared-tools] closing: ${error.message}\n`)).finally(() => {
      ended = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const database of databases) { try { database.close() } catch { /* already closed by its owner */ } }
      databases.clear()
      stdin.destroy()
      own.removeAllListeners()
      onExit(code)
    })
  }
  const own = agentProcess({ env, cwd, pid, ppid, stdin, stdout, stderr, onExit: finish })

  const refused = what => tell(`[shared-tools] refused ${what}\n`)
  const Database = packages('better-sqlite3')
  const TrackedDatabase = new Proxy(Database, {
    construct(target, args) {
      const database = new target(...args)
      databases.add(database)
      return database
    },
  })
  const guarded = {
    fs: guardedFs({ roots: [ROOT, configDir, ...SHARED_STATE(env)], itself: [path.join(env.HOME || '/nonexistent', '.claude')], cwd, refused }),
    child_process: guardedChildProcess(refused),
  }
  guarded['fs/promises'] = { ...guarded.fs.promises, default: guarded.fs.promises }
  const require = name => {
    const builtin = name.replace(/^node:/, '')
    if (guarded[builtin]) return guarded[builtin]
    if (builtin === 'process') return own
    if (builtin === 'module') return { createRequire: () => require }
    if (name === 'better-sqlite3') return TrackedDatabase
    if (!builtinModules.includes(builtin) && (name.startsWith('.') || path.isAbsolute(name))) {
      guarded.fs.accessSync(name)
    }
    return packages(name)
  }

  const track = start => (callback, ms, ...args) => {
    const timer = start((...given) => {
      if (start === setTimeout) timers.delete(timer)
      if (!closed) callback(...given)
    }, ms, ...args)
    // What starts while the tools are closing, or later, must not hold them.
    if (ended) clearTimeout(timer)
    else timers.add(timer)
    return timer
  }
  const untrack = timer => { timers.delete(timer); clearTimeout(timer) }
  const print = (...args) => stderr.write(`${args.map(value => (typeof value === 'string' ? value : value?.stack || JSON.stringify(value))).join(' ')}\n`)
  const ownConsole = { ...console, log: print, info: print, warn: print, error: print, debug: print }

  const tools = { exports: {} }
  run(tools, tools.exports, require, own, ownConsole, track(setTimeout), track(setInterval), untrack, untrack)
  return {
    write: line => { if (!closed) stdin.write(`${line}\n`) },
    agentId: () => tools.exports.activeAgentId?.() || env.FLEET_ID || null,
    // The agent called a tool, though not one answered here: it hears notices.
    noteRequest: () => tools.exports.noteClientRequest?.(),
    noteListed: () => tools.exports.noteClientListedTools?.(),
    close: () => finish(0),
  }
}

// What the tools use beside tlda's own folders, all of it theirs or Claude
// Code's record of its sessions, where they tell a subagent's call from its
// parent's. Every fenced agent can read these itself.
const SHARED_STATE = env => {
  const home = path.join(env.HOME || '/nonexistent', '.claude')
  const claude = env.CLAUDE_CONFIG_DIR || home
  const database = path.join(home, 'fleet-identity.sqlite')
  return [
    path.join(claude, 'projects'), path.join(home, 'projects'), path.join(home, 'sessions'),
    path.join(home, 'fleet-roster'), path.join(home, 'agent-tasks.json'),
    database, `${database}-wal`, `${database}-shm`,
    PANE_INPUT_LOCK_DIR, EXIT_LOG_PATH, `${EXIT_LOG_PATH}.1`,
  ]
}
