// The whole way in on this machine: the real tlda server and front door, the
// door, the line, the box, and stand-ins for the hosting company's edge. The
// box and the line's ssh run in Docker; needs Docker and openssl. What confines
// the office end on a Mac is tested by tests/claude-door-mac.sh.
//
//   node tests/claude-door-chain.browser.mjs --build   build the images first
//   node tests/claude-door-chain.browser.mjs --keep    leave it running to attack
import '../server/lib/test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright'
import { waitForSandboxServer, watchSpawnedChild } from '../cli/lib/dev-worktree.mjs'
import { spawnDetachedServer } from '../cli/lib/server-start.mjs'
import { createFrontDoor } from '../scripts/hosted-front-door.mjs'
import { createKnock, createSignIn } from './claude-door-sign-in.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url)), runScript = join(repo, 'claude-door/run.mjs')
const NAME = 'door.example.org', PRIVATE = 'https://signin.example-tailnet.ts.net', OFFICE = '203.0.113.7', KEEP = process.argv.includes('--keep')
const run = promisify(execFile)
const sleep = ms => new Promise(done => setTimeout(done, ms))
const listen = (server, host = '127.0.0.1') => new Promise(done => server.listen(0, host, () => done(server.address().port)))
const freePort = async () => { const probe = net.createServer(); const port = await listen(probe); await new Promise(done => probe.close(done)); return port }

test('the whole way in', { timeout: 110_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-door-chain-')), secrets = join(dir, 'secrets'), undo = []
  mkdirSync(secrets)
  t.after(async () => { if (KEEP) return; for (const step of undo.reverse()) await Promise.resolve(step()).catch(error => console.error(error.message)); await sleep(300); rmSync(dir, { recursive: true, force: true }) })
  const sh = (file, args, options = {}) => run(file, args, { cwd: repo, maxBuffer: 1 << 24, ...options })
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
  if (process.argv.includes('--build')) await Promise.all([sh('docker', ['build', '-q', '-t', 'claude-door-box', 'claude-door/box']), sh('docker', ['build', '-q', '-t', 'claude-door-ssh', '-f', 'tests/claude-door-ssh.Dockerfile', 'tests'])])

  // --- tlda, as deployed: a gate-off server on loopback, and the front door beside it.
  const configDir = join(dir, 'config'); mkdirSync(configDir)
  const tldaPort = await freePort(), base = `http://127.0.0.1:${tldaPort}`, token = randomBytes(32).toString('hex')
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(tldaPort), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'claude-door-test', PROJECTS_DIR: join(dir, 'projects'), TLDA_FLEET_DB: join(dir, 'fleet.db'), TLDA_CLASSROOM_DB: join(dir, 'classroom.db'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_TLS_CERT: join(dir, 'none.pem'), TLDA_TLS_KEY: join(dir, 'none.pem'), TLDA_CHAT_LOGIN_TOKEN: token })
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ uploadDir: join(dir, 'uploads'), hostedEvents: { namespace: 'claude-door-test', callbackOrigins: [],
    bindings: [{ recipientId: 'fleet:claude-ai-connector', hostedThreadId: 'claude-ai', tokenEnv: 'TLDA_CHAT_LOGIN_TOKEN', initializeClient: true, chatLogin: {}, documentRead: true, fleetRead: true, fleetChat: { mode: 'local' } }] } }))
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: claude-door-test\n  values:\n    claude-door-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(repo)}\nterminalInputAllowed: false\n`)
  let tlda, startup
  spawnDetachedServer({ serverScript: join(repo, 'server/unified-server.mjs'), port: tldaPort, logFile: join(dir, 'server.log'), baseEnv: env, env: {}, onSpawn: child => { tlda = child; startup = watchSpawnedChild(child) } })
  undo.push(() => tlda.kill('SIGKILL'))
  const front = createFrontDoor({ token, upstream: base, log: () => {} })
  const frontPort = await listen(front); undo.push(() => { front.closeAllConnections(); front.close() })

  // --- keys and a certificate from a private authority.
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=test authority')
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${NAME}.key`, '-out', 'door.csr', '-subj', `/CN=${NAME}`)
  writeFileSync(join(dir, 'ext'), `subjectAltName=DNS:${NAME}`)
  openssl('x509', '-req', '-in', 'door.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'ext', '-out', `${NAME}.crt`)
  await sh('docker', ['run', '--rm', '-u', `${process.getuid()}`, '-v', `${secrets}:/keys`, '--entrypoint', 'sh', 'claude-door-ssh', '-c', 'for name in line_key box_host_key; do ssh-keygen -q -t ed25519 -N "" -C "" -f /keys/$name; done'])
  for (const [name, value] of [['upstream_token', token], ['dns_token', 'unused']]) writeFileSync(join(secrets, name), value)
  execFileSync('chmod', ['600', join(secrets, 'line_key')])

  // --- the box, and the hosting edge that tells it who is calling.
  const boxPorts = { claude: await freePort(), line: await freePort() }
  await sh('docker', ['run', '-d', '--name', 'claude-door-box-test', '-p', `127.0.0.1:${boxPorts.claude}:8443`, '-p', `127.0.0.1:${boxPorts.line}:2222`,
    '-e', `DOOR_NAME=${NAME}`, '-e', `OFFICE_ADDRESS=${OFFICE}`, '-e', `BOX_HOST_KEY=${readFileSync(join(secrets, 'box_host_key'), 'utf8')}`, '-e', `LINE_PUBLIC_KEY=${readFileSync(join(secrets, 'line_key.pub'), 'utf8').trim()}`, 'claude-door-box'])
  undo.push(() => sh('docker', ['rm', '-f', 'claude-door-box-test']))
  const through = (port, from) => { const socket = net.connect(port, '127.0.0.1'); socket.write(`PROXY TCP4 ${from} 10.0.0.1 40000 443\r\n`); return socket }
  const lineEdge = net.createServer(socket => { const box = through(boxPorts.line, OFFICE); socket.pipe(box).pipe(socket); for (const s of [socket, box]) s.on('error', () => { socket.destroy(); box.destroy() }) })
  const lineEdgePort = await listen(lineEdge); undo.push(() => lineEdge.close())

  // --- the office end, with the settings its scripts give it.
  const privatePort = await freePort(), publicPort = await freePort()
  mkdirSync(join(dir, 'line'), { mode: 0o777 }); execFileSync('chmod', ['777', join(dir, 'line')])
  const doorEnv = { PATH: process.env.PATH, DOOR_PUBLIC_URL: `https://${NAME}`, DOOR_PRIVATE_URL: PRIVATE, DOOR_PUBLIC_PORT: publicPort, DOOR_PRIVATE_PORT: privatePort, DOOR_UPSTREAM: `http://127.0.0.1:${frontPort}`,
    DOOR_UPSTREAM_TOKEN_FILE: join(secrets, 'upstream_token'), DOOR_DATABASE: join(dir, 'door.db'), DOOR_CERT: join(dir, `${NAME}.crt`), DOOR_KEY: join(dir, `${NAME}.key`) }
  const door = command => sh(process.execPath, [runScript, command], { env: doorEnv })
  let doorProcess, doorLog = ''
  const stopOffice = async () => { doorProcess?.kill('SIGKILL'); await sh('docker', ['rm', '-f', 'claude-door-line-test']) }
  undo.push(stopOffice)
  const up = async () => {
    doorProcess = spawn(process.execPath, [runScript, 'serve'], { env: doorEnv })
    for (const stream of [doorProcess.stdout, doorProcess.stderr]) stream.on('data', chunk => { doorLog += chunk })
    await sh('docker', ['run', '-d', '--name', 'claude-door-line-test', '--network', 'host', '-u', `${process.getuid()}`, '-v', `${join(repo, 'claude-door/office/line.sh')}:/line.sh:ro`, '-v', `${secrets}:/keys:ro`, '-v', `${join(dir, 'line')}:/line`,
      '-e', 'BOX_ADDRESS=127.0.0.1', '-e', `BOX_PORT=${lineEdgePort}`, '-e', 'DOOR_ADDRESS=127.0.0.1', '-e', `DOOR_PORT=${publicPort}`, '-e', 'LINE_KEY=/keys/line_key', '-e', 'BOX_HOST_KEY=/keys/box_host_key.pub', '-e', 'LINE_STATE=/line', 'claude-door-ssh', '/bin/sh', '/line.sh'])
  }
  await Promise.all([up(), waitForSandboxServer(startup, base, join(dir, 'server.log'), { timeoutMs: 40_000 })])

  const browser = await chromium.launch(); undo.push(() => browser.close())
  const knock = createKnock({ ca: readFileSync(join(dir, 'ca.crt')), name: NAME, open: ({ from = '160.79.104.10' }) => through(boxPorts.claude, from) })
  const signIn = await createSignIn({ expect: () => door('connect'), browser, knock, publicOrigin: `https://${NAME}`, privateOrigin: PRIVATE, privatePort })
  const { claude, approve, renew, save } = signIn
  const answered = async () => { for (let i = 0; i < 50; i++) { const reply = await knock('GET', '/.well-known/oauth-protected-resource/mcp').catch(() => null); if (reply) return reply.status; await sleep(250) } return 'no answer' }
  const logs = async () => `${doorLog}\n${(await sh('docker', ['logs', '--tail', '12', 'claude-door-line-test'])).stderr}`
  if (await answered() !== 200) assert.fail(`the line did not come up\n${await logs()}`)
  let id = 0
  const tool = async (provider, name, args = {}) => {
    const reply = await knock('POST', '/mcp', { headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${provider.saved.tokens.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: name === 'tools/list' ? name : 'tools/call', params: name === 'tools/list' ? {} : { name, arguments: args } }) })
    if (reply.status !== 200) throw Object.assign(new Error(`HTTP ${reply.status}`), { status: reply.status })
    return JSON.parse(reply.text).result
  }
  const mine = claude()

  await t.test('the owner saves a passkey with a code from the office, and connects Claude', async () => {
    const said = (await door('add-passkey')).stdout
    assert.match(await save(/Code: (\S+)/.exec(said)[1]), /Saved/)
    await approve(mine)
  })
  await t.test('Claude has every tool dot has, and two chats message each other through the real server', async () => {
    const names = (await tool(mine, 'tools/list')).tools.map(entry => entry.name)
    for (const name of ['ack_inbox', 'annotations', 'chat', 'document_search', 'documents', 'hosted_binding', 'inbox', 'ref', 'roster', 'search', 'tasks', 'thread', 'view']) assert.ok(names.includes(name), `${name} is missing from ${names}`)
    const [a, b] = [(await tool(mine, 'login', { name: 'one' })).structuredContent, (await tool(mine, 'login', { name: 'two' })).structuredContent]
    assert.equal((await tool(mine, 'chat', { session_key: a.session_key, to: b.recipient_id, message: 'hello from one' })).isError, false)
    assert.deepEqual((await tool(mine, 'inbox', { session_key: b.session_key })).structuredContent.messages.map(m => m.text), ['hello from one'])
  })
  await t.test('the box turns away every other address and name, and holds no key to the traffic', async () => {
    await Promise.all([assert.rejects(knock('GET', '/.well-known/oauth-authorization-server', { from: '203.0.113.9' })), assert.rejects(knock('GET', '/.well-known/oauth-authorization-server', { name: 'other.example.org' }))])
    const files = (await sh('docker', ['exec', 'claude-door-box-test', 'sh', '-c', 'cat /run/sshd/* /etc/haproxy/haproxy.cfg; env'])).stdout
    for (const secret of [token, mine.saved.tokens.access_token, readFileSync(join(dir, `${NAME}.key`), 'utf8').split('\n')[1]]) assert.equal(files.includes(secret), false)
  })
  await t.test('from the box, the line leads only to the door\'s public listener', async () => {
    const box = command => sh('docker', ['exec', 'claude-door-box-test', 'sh', '-c', command]).then(result => result.stdout)
    const listening = (await box('netstat -ltn')).split('\n').filter(line => /127\.0\.0\.1:/.test(line)).map(line => line.trim().split(/\s+/)[3]).sort()
    assert.deepEqual(listening, ['127.0.0.1:22', '127.0.0.1:8444'])
    // A box taken over can speak to the door as it likes; without the sign-in that is a refusal.
    const lied = await box(`apk --version >/dev/null; (printf 'PROXY TCP4 160.79.104.10 1.1.1.1 1 443\\r\\nGET /mcp HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'; sleep 1) | nc -w 2 127.0.0.1 8444 | head -c 200`)
    assert.doesNotMatch(lied, /HTTP\/1\.1 200/)
  })
  await t.test('cut closes it at once, ends the sign-in, and opening it again does not bring that back', async () => {
    const call = tool(mine, 'login', { name: 'three' }).catch(() => {}); await stopOffice(); await call // what `door cut` does first
    assert.match((await door('cancel')).stdout, /Ended 1 sign-in/)
    await assert.rejects(knock('GET', '/.well-known/oauth-protected-resource'))
    await up(); assert.equal(await answered(), 200)
    await assert.rejects(tool(mine, 'tools/list'), error => error.status === 401)
    await assert.rejects(renew(mine), error => error.errorCode === 'invalid_grant')
    const again = claude(); await approve(again)
    assert.ok((await tool(again, 'tools/list')).tools.length)
  })
  if (KEEP) {
    writeFileSync(join(dir, 'README'), `box: docker exec -it claude-door-box-test sh\nClaude side of the box: 127.0.0.1:${boxPorts.claude} (send a PROXY line first)\nprivate page: 127.0.0.1:${privatePort} as ${PRIVATE}\ntlda: ${base}\nfront door: 127.0.0.1:${frontPort}\ncommands: env ${Object.entries(doorEnv).map(([k, v]) => `${k}=${v}`).join(' ')} node ${runScript} <command>\n`)
    console.log(`\nLeft running. See ${dir}/README. Stop this program to end tlda; then docker rm -f claude-door-box-test claude-door-line-test.\n`)
    await new Promise(done => process.once('SIGINT', done))
  }
})
