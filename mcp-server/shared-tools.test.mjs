import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileAgentTools, startAgentTools } from './lib/agent-tools.mjs'
import { answeredHere } from './lib/tool-route.mjs'
import { guardedChildProcess, guardedFs } from './lib/tool-files.mjs'
import { toolsSocketPath } from '../shared/tools-socket-path.mjs'
import { sharedToolsFor, toolsCommand } from '../agent-launch/shared-tools.mjs'

const CONFIG = 'environments:\n  default: local\n  values:\n    local:\n      database: http://127.0.0.1:9\n      store: http://127.0.0.1:9\n      licenseKey: ""\n'
const here = path.dirname(fileURLToPath(import.meta.url))

test('a call that names a file, or might, is not answered outside the fence', () => {
  for (const [name, args] of [
    ['chat', { to: 'a', message: 'see [it](notes.md)' }],
    ['chat', { to: 'a', message: 'in ~/work now' }],
    ['chat', { to: 'a', message: 'open `src/x`' }],
    ['chat', { to: 'a', file: 'x' }],
    ['report', { summary: 'done', test_evidence: 'run.log' }],
    ['report', { summary: 'done', files_changed: ['Makefile'] }],
    ['delegate', { agent: 'a', success_criteria: ['a.txt exists'] }],
    ['inbox', { output: 'mail' }], ['inbox', { drain: true }],
    ['roster', { env: 'other' }],
    ['region_transfer', {}], ['view', {}], ['a tool nobody listed', {}],
  ]) assert.equal(answeredHere(name, args), false, `${name} ${JSON.stringify(args)}`)
  for (const [name, args] of [
    ['inbox', {}], ['inbox', { output: 'context', drain: false }], ['login', {}],
    ['thread', { agent: 'a', project: 'some/paper' }],
    ['chat', { to: 'a | b', message: 'Done. See https://example.org/a/b.html' }],
  ]) assert.equal(answeredHere(name, args), true, `${name} ${JSON.stringify(args)}`)
})

test('the shared process opens its own folders and nothing else', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tool-files-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const mine = path.join(dir, 'mine'); const agents = path.join(dir, 'agents')
  fs.mkdirSync(mine); fs.mkdirSync(agents)
  fs.writeFileSync(path.join(agents, 'secret'), 's'); fs.writeFileSync(path.join(mine, 'ok'), 'ok')
  fs.symlinkSync(agents, path.join(mine, 'way-out'))
  const refused = []
  const guarded = guardedFs({ roots: [mine], itself: [dir], cwd: agents, refused: what => refused.push(what) })
  const no = { code: 'EOUTSIDESHAREDTOOLS' }
  assert.equal(guarded.readFileSync(path.join(mine, 'ok'), 'utf8'), 'ok')
  assert.equal(await guarded.promises.readFile(path.join(mine, 'ok'), 'utf8'), 'ok')
  for (const file of [path.join(agents, 'secret'), 'secret', path.join(mine, '..', 'agents', 'secret'),
    path.join(mine, 'way-out', 'secret'), `${mine}-beside`, new URL(`file://${agents}/secret`), Buffer.from('secret')]) {
    for (const call of ['readFileSync', 'existsSync', 'statSync', 'realpathSync', 'openSync', 'createReadStream']) {
      assert.throws(() => guarded[call](file), no, `${call} ${file}`)
    }
    await assert.rejects(async () => guarded.promises.readFile(file), no)
  }
  assert.throws(() => guarded.writeFileSync(path.join(mine, 'way-out', 'new'), 'x'), no)
  assert.throws(() => guarded.renameSync(path.join(mine, 'ok'), path.join(agents, 'ok')), no)
  assert.throws(() => guarded.copyFileSync(path.join(agents, 'secret'), path.join(mine, 'copy')), no)
  assert.throws(() => guarded.symlinkSync(agents, path.join(mine, 'again')), no)
  guarded.mkdirSync(dir, { recursive: true })
  assert.throws(() => guarded.writeFileSync(path.join(dir, 'x'), 'x'), no)
  assert.ok(refused.length)
  assert.throws(() => guardedChildProcess().execFileSync('ls'), no)
  // Everything `fs` can do with a path is covered, also what Node adds later.
  for (const key of Object.keys(fs)) if (typeof fs[key] === 'function' && !/^[A-Z]/.test(key)) assert.notEqual(guarded[key], fs[key], key)
})

test('an agent that has ended holds nothing', { timeout: 60_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tools-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const entry = path.join(dir, 'tools.mjs')
  // Tools that leave a timer running, and start another while they are closed.
  fs.writeFileSync(entry, `setInterval(() => {}, 5)
    export const activeAgentId = () => process.env.FLEET_ID
    export const closeFleet = async () => { setTimeout(() => setInterval(() => {}, 5), 0); await null }`)
  const run = await compileAgentTools({ entry })
  const before = process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length
  await Promise.all(['a', 'b'].map(id => new Promise(resolve => {
    const tools = startAgentTools(run, { env: { FLEET_ID: id, HOME: dir }, cwd: dir, pid: 1, ppid: 1, configDir: dir, send() {}, tell() {}, onExit: resolve })
    assert.equal(tools.agentId(), id)
    tools.close()
  })))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length, before)
})

test('sharedTools names the agents that share, and nobody does without it', () => {
  const managed = { command: '/n/node', args: ['/r/mcp-server/index.mjs'] }
  const command = (sharedTools, name = 'a') => toolsCommand(managed, { config: { sharedTools }, name, configDir: '/c', envName: 'local', perl: process.execPath })
  assert.equal(command(undefined), managed)
  assert.equal(command(['b']), managed)
  for (const value of ['all', ['a']]) {
    assert.deepEqual(command(value).args, ['/r/mcp-server/tools-relay.pl', toolsSocketPath('/c', 'local'), '/n/node', '/r/mcp-server/index.mjs'])
  }
  assert.throws(() => sharedToolsFor({ sharedTools: 'a' }), /sharedTools must be/)
  assert.ok(Buffer.byteLength(toolsSocketPath('/a/long/folder'.repeat(20), 'local')) < 104)
})

test('agents share one process, each as itself, and outlive it', { timeout: 60_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-tools-'))
  const configDir = path.join(dir, 'config'); const home = path.join(dir, 'home')
  fs.mkdirSync(configDir); fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(configDir, 'daemon.yaml'), CONFIG)
  const env = { PATH: process.env.PATH, HOME: home, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'local', TLDA_TOOLS_IDLE_MS: '700' }
  const running = new Set()
  t.after(() => { for (const child of running) child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(toolsSocketPath(configDir, 'local'), { force: true }) })
  const run = (command, args, options) => { const child = spawn(command, args, options); running.add(child); child.once('exit', () => running.delete(child)); return child }
  const startHost = async () => {
    const host = run(process.execPath, [path.join(here, 'shared-tools.mjs')], { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    let said = ''
    host.stderr.on('data', text => { said += text })
    await new Promise((resolve, reject) => { host.once('message', resolve); host.once('exit', code => reject(new Error(`exit ${code}: ${said}`))) })
    return host
  }
  const agent = async name => {
    const cwd = path.join(dir, name); fs.mkdirSync(cwd)
    const relay = run('perl', [path.join(here, 'tools-relay.pl'), toolsSocketPath(configDir, 'local'), process.execPath, path.join(here, 'index.mjs')],
      { cwd, env: { ...env, FLEET_ID: `fleet:${name}`, FLEET_HARNESS: 'claude', FLEET_TMUX_SESSION: name }, stdio: ['pipe', 'pipe', 'pipe'] })
    let said = ''; let next = 0; const waiting = new Map()
    relay.stderr.on('data', text => { said += text })
    readline.createInterface({ input: relay.stdout }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id) })
    const ask = (method, params = {}) => new Promise(resolve => { waiting.set(++next, resolve); relay.stdin.write(`${JSON.stringify({ method, params, jsonrpc: '2.0', id: next })}\n`) })
    await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    relay.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    return { relay, cwd, said: () => said, tools: async () => (await ask('tools/list')).result.tools.map(tool => tool.name),
      call: async (tool, args) => (await ask('tools/call', { name: tool, arguments: args })).result }
  }

  let host = await startHost()
  const [a, b] = await Promise.all([agent('one'), agent('two')])
  const names = await a.tools()
  assert.ok(names.includes('chat') && names.includes('view'))
  assert.match(a.said(), /agent=fleet%3Aone/); assert.doesNotMatch(a.said(), /fleet%3Atwo/)
  assert.match(b.said(), /agent=fleet%3Atwo/)

  // Each agent's files are opened where the agent is.
  for (const each of [a, b]) {
    fs.writeFileSync(path.join(each.cwd, 'from.md'), `${path.basename(each.cwd)}\n`); fs.writeFileSync(path.join(each.cwd, 'to.md'), 'x\n')
    const result = await each.call('region_transfer', { source_file: 'from.md', source_start_line: 1, source_end_line: 1, target_file: 'to.md', target_start_line: 1, target_end_line: 1, expected: 'x' })
    assert.ok(!result.isError, result.content[0].text)
    assert.equal(fs.readFileSync(path.join(each.cwd, 'to.md'), 'utf8'), `${path.basename(each.cwd)}\n`)
  }

  // The shared process dies: a new one is told who each agent is.
  const gone = new Promise(resolve => host.once('exit', resolve))
  host.kill('SIGKILL'); await gone
  const asked = a.tools()
  host = await startHost()
  assert.deepEqual(await asked, names)
  assert.deepEqual(await b.tools(), names)

  const ended = new Promise(resolve => b.relay.once('exit', resolve))
  b.relay.stdin.end()
  assert.equal(await ended, 0)
  assert.deepEqual(await a.tools(), names)

  // Without one, an agent that starts has the complete tools.
  host.kill('SIGKILL'); await new Promise(resolve => host.once('exit', resolve))
  const c = await agent('three')
  assert.deepEqual(await c.tools(), names)
  assert.match(c.said(), /starting the complete tools/)
})
