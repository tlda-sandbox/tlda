import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const reachable = (host, port) => new Promise(done => {
  const socket = createConnection({ host, port, timeout: 1500 })
  for (const [event, answer] of [['connect', true], ['error', false], ['timeout', false]]) socket.once(event, () => { socket.destroy(); done(answer) })
})

// The real server on its fixed ports, so this needs a machine where no agent
// is already running one.
test('the local ports answer programs on this machine, run nothing they are sent, and refuse web pages', async t => {
  if (await reachable('127.0.0.1', 5174) || await reachable('127.0.0.1', 5175)) return t.skip('another tools server holds these ports')
  const dir = mkdtempSync(join(tmpdir(), 'tools-ports-')), mark = join(dir, 'ran')
  // Nothing listens at this address; the ports don't need it.
  const nowhere = 'http://127.0.0.1:9'
  writeFileSync(join(dir, 'daemon.yaml'), `environments:\n  default: local-ports\n  values:\n    local-ports:\n      database: ${nowhere}\n      store: ${nowhere}\n      licenseKey: ""\n`)
  writeFileSync(join(dir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
  let said = ''
  const server = spawn(process.execPath, [fileURLToPath(new URL('./index.mjs', import.meta.url))], {
    stdio: ['pipe', 'ignore', 'pipe'],
    env: { ...process.env, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'local-ports', FLEET_ID: '', TLDA_TOKEN_AGENT: 'local-ports' },
  })
  server.stderr.on('data', bytes => { said += bytes })
  t.after(() => { server.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }) })
  for (const end = Date.now() + 30_000; !(await reachable('127.0.0.1', 5174)) && Date.now() < end;) await new Promise(done => setTimeout(done, 200))
  assert.ok(await reachable('127.0.0.1', 5174), said)

  const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:5174${path}`, { method: 'POST', body: JSON.stringify(body), headers })
  const answer = await post('/highlight-line', { project: 'nowhere', file: `x"; touch "${mark}"; "`, line: 1 })
  assert.equal((await answer.json()).ok, false)
  assert.equal(existsSync(mark), false, 'the file name was run as a command')

  const page = { origin: 'https://example.invalid' }
  assert.equal((await post('/scroll', { x: 1, y: 1 }, page)).status, 403)
  assert.equal((await post('/scroll', { x: 1, y: 1 })).status, 200)
  const opens = headers => new Promise(done => {
    const socket = new WebSocket('ws://127.0.0.1:5175', { headers })
    socket.once('open', () => { socket.close(); done(true) })
    socket.once('error', () => done(false))
  })
  assert.deepEqual([await opens({}), await opens(page)], [true, false])

  const outside = Object.values(networkInterfaces()).flat().find(address => address.family === 'IPv4' && !address.internal)?.address
  if (outside) assert.deepEqual([await reachable(outside, 5174), await reachable(outside, 5175)], [false, false])
})
