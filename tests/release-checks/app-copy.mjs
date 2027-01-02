// A complete, private copy of tlda: the message broker and the server, run from
// a built checkout with empty data, configured by the app's own `tlda config
// init` and self-host setup. Everything listens on this machine only, and
// stop() ends every process it started.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function unusedPorts(count) {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })))
  const ports = servers.map(server => server.address().port)
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
  return ports
}

/** Addresses the process groups are listening on, as `ss` reports them. */
function listeners(groups) {
  const members = new Set(execFileSync('ps', ['-eo', 'pid=,pgid='], { encoding: 'utf8' }).trim().split('\n')
    .map(line => line.trim().split(/\s+/).map(Number)).filter(([, group]) => groups.includes(group)).map(([pid]) => pid))
  return execFileSync('ss', ['-ltnpH'], { encoding: 'utf8' }).trim().split('\n')
    .filter(line => [...line.matchAll(/pid=(\d+)/g)].some(match => members.has(Number(match[1]))))
    .map(line => line.trim().split(/\s+/)[3])
}

const isLocal = address => address.startsWith('127.') || address.startsWith('[::1]')

function requireOutsideGit(dir) {
  let existing = resolve(dir)
  while (!existsSync(existing)) existing = dirname(existing)
  const cwd = realpathSync(existing)
  let repository
  try {
    repository = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd, env: { PATH: process.env.PATH, GIT_DISCOVERY_ACROSS_FILESYSTEM: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    if (error.status === 128 && error.stderr?.startsWith('fatal: not a git repository')) return
    throw new Error(`Could not verify the release check folder ${dir}: ${error.message}`, { cause: error })
  }
  throw new Error(`The release check folder ${dir} is inside the Git repository ${repository}. The app copy did not start.`)
}

// Source edits need Git proposals to this copy's own server. Disable every
// other push, including a sandbox hook or an accidentally inherited remote.
export function privateCopyGitEnv(dir, ...origins) {
  const hooks = resolve(dir, 'git-hooks')
  mkdirSync(hooks, { recursive: true })
  writeFileSync(join(hooks, 'pre-push'), `#!/usr/bin/env node
const target = process.argv[3]
const origin = URL.canParse(target) ? new URL(target).origin : null
if (!${JSON.stringify(origins)}.includes(origin)) {
  console.error('Release check Git pushes are allowed only to its own loopback server.')
  process.exitCode = 1
}
`, { mode: 0o700 })
  return {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    // Linking a paper reads its history with a local shared clone. The
    // pre-push hook still refuses writes to a file transport destination.
    GIT_ALLOW_PROTOCOL: 'file:http', NO_PROXY: '127.0.0.1',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks,
    GIT_CONFIG_KEY_1: 'http.proxy', GIT_CONFIG_VALUE_1: 'http://127.0.0.1:1',
    GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false',
  }
}

/**
 * The browser's way to the copy, which a check can cut and restore like a lost
 * connection: every open connection drops and new ones are refused.
 */
async function openNetwork(port, target) {
  const open = new Set()
  let down = false
  const relay = createServer(near => {
    if (down) { near.destroy(); return }
    const far = connect(target, '127.0.0.1')
    for (const [from, to] of [[near, far], [far, near]]) {
      open.add(from)
      from.on('error', () => {})
      from.on('close', () => { open.delete(from); to.destroy() })
      from.pipe(to)
    }
  })
  await new Promise((resolve, reject) => { relay.once('error', reject); relay.listen(port, '127.0.0.1', resolve) })
  const drop = () => { for (const socket of open) socket.destroy() }
  return { cut: () => { down = true; drop() }, restore: () => { down = false }, close: () => { down = true; drop(); relay.close() } }
}

export async function startCopy({ appDir, dir, natsServer = 'nats-server', withDaemon = false, services = {} }) {
  requireOutsideGit(appDir)
  requireOutsideGit(dir)
  const tempRoot = process.env.TMPDIR || '/tmp'
  requireOutsideGit(tempRoot)
  const configDir = join(dir, 'config')
  for (const sub of ['config', 'projects', 'uploads', 'home']) mkdirSync(join(dir, sub), { recursive: true })
  const [port, brokerPort, brokerWsPort, browserPort] = await unusedPorts(4)
  const origin = `http://127.0.0.1:${port}`
  const browserOrigin = `http://127.0.0.1:${browserPort}`
  const publicOrigin = services.browserTlsPort ? 'https://127.0.0.1:' + Number(services.browserTlsPort) : browserOrigin
  // Its temporary folder is its own: the app names a build's folder after the
  // project and the millisecond, so copies sharing one could share a build. The
  // name is short because the daemon keeps a socket there, and a socket's whole
  // path can be no longer than about a hundred characters.
  const temporary = mkdtempSync(join(tempRoot, 'c-'))
  // Built from nothing, so no setting or credential of the caller reaches it.
  const env = {
    PATH: process.env.PATH, ...(process.env.TEXMFHOME ? { TEXMFHOME: process.env.TEXMFHOME } : {}), LANG: 'C.UTF-8', HOME: join(dir, 'home'), TMPDIR: temporary,
    TLDA_CONFIG_DIR: configDir, TLDA_FLEET_DB: join(configDir, 'fleet.db'),
    PROJECTS_DIR: join(dir, 'projects'), TLDA_UPLOAD_DIR: join(dir, 'uploads'),
    HOST: '127.0.0.1', PORT: String(port),
    GIT_AUTHOR_NAME: 'release-checks', GIT_AUTHOR_EMAIL: 'checks@example.test',
    GIT_COMMITTER_NAME: 'release-checks', GIT_COMMITTER_EMAIL: 'checks@example.test',
    ...services.env,
    ...privateCopyGitEnv(dir, origin, browserOrigin),
  }
  const setup = args => execFileSync(process.execPath, args, {
    cwd: appDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, TLDA_PUBLIC_ORIGIN: publicOrigin, TLDA_MACHINE_ID: 'checks', TLDA_BROKER_PORT: String(brokerPort), TLDA_BROKER_WS_PORT: String(brokerWsPort) },
  })
  setup(['cli/tlda.mjs', 'config', 'init'])
  setup(['scripts/configure-selfhost-fly.mjs'])
  for (const [name, value] of Object.entries(services.serverSettings ?? {})) appendFileSync(join(configDir, 'server.yaml'), `\n${name}: ${JSON.stringify(value)}\n`)

  const network = await openNetwork(browserPort, port)
  const groups = []
  const launch = (name, command, args, extraEnv = {}) => {
    const log = openSync(join(dir, `${name}.log`), 'a')
    const child = spawn(command, args, { cwd: appDir, detached: true, stdio: ['ignore', log, log], env: { ...env, ...extraEnv } })
    groups.push(child.pid)
    return child
  }
  const stop = async () => {
    network.close()
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      for (const group of groups) { try { process.kill(-group, signal) } catch { /* already gone */ } }
      if (signal === 'SIGTERM') await sleep(1500)
    }
    rmSync(temporary, { recursive: true, force: true })
  }
  const tail = name => { try { return readFileSync(join(dir, `${name}.log`), 'utf8').slice(-2500) } catch { return '(no log)' } }

  try {
    launch('broker', natsServer, ['-c', join(configDir, 'broker', 'nats-server.conf')])
    const server = launch('server', process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
      TLDA_BROKER_PASSWORD: readFileSync(join(configDir, 'broker', 'password'), 'utf8').trim(),
    })
    const deadline = Date.now() + 120_000
    for (;;) {
      const healthy = await fetch(`${origin}/api/health`).then(async r => r.ok && (await r.json()).ok, () => false)
      if (healthy) break
      if (server.exitCode != null || Date.now() > deadline) {
        throw new Error(`The copy of tlda did not start (exit ${server.exitCode}).\nserver log:\n${tail('server')}\nbroker log:\n${tail('broker')}`)
      }
      await sleep(250)
    }
    const addresses = listeners(groups)
    const open = addresses.filter(address => !isLocal(address))
    if (open.length) throw new Error(`The copy of tlda accepts connections from other machines on ${open.join(', ')}; stopped it.`)
    if (!addresses.length) throw new Error('Could not see which addresses the copy of tlda listens on, so could not confirm it is private; stopped it.')
    // The daemon a person's or agent's own machine runs. It watches linked
    // checkouts and sends what changes in them. Its tmux is private too: the
    // machine's own sessions are none of its business.
    const machine = { TLDA_ENV: 'loopback', TMUX_TMPDIR: join(dir, 'home') }
    if (withDaemon) launch('daemon', process.execPath, ['bin/fleet-daemon.mjs'], machine)
    // Not the kind that waits: other screens' runs share this process, and would stop hearing from their copies.
    const cli = async (args, cwd) => (await promisify(execFile)(process.execPath, [join(appDir, 'cli/tlda.mjs'), ...args], {
      cwd, encoding: 'utf8', timeout: 180_000, env: { ...env, ...machine },
    })).stdout
    return { origin, browserOrigin, network, port, dir, appDir, configDir, env, stop, tail, cli, groups, addresses }
  } catch (error) {
    await stop()
    throw error
  }
}

/**
 * A project made of `files`, each a path and its text, built and ready to open.
 * `roots` are its documents, when some of the files only support them.
 */
export async function createProject(origin, { name, title, files, roots = files.map(([path]) => path) }) {
  const post = async (path, body) => {
    const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`)
    return response.json()
  }
  await post('/api/projects', { name, title, documentRoots: roots.map(path => ({ path })) })
  await post(`/api/projects/${name}/source-room/files`, {
    sourceManifest: files.map(([path]) => path), expectedRevision: null, editedBy: 'release-checks',
    files: files.map(([path, content]) => ({ path, content })),
  })
  const deadline = Date.now() + 120_000
  let status
  while (Date.now() < deadline) {
    const project = await fetch(`${origin}/api/projects/${name}`).then(r => r.json())
    status = project.buildStatus
    if (status === 'success') return name
    if (status === 'failed' || status === 'error') break
    await sleep(500)
  }
  throw new Error(`The project ${name} did not build; its build status is ${status}.`)
}

/** A one-page document, so the app opens the way it does for a reader. */
export const createDocument = (origin, name = 'garden-notes') => createProject(origin, {
  name, title: 'Garden notes',
  files: [['main.md', '# Garden notes\n\nA short page for the release checks to open.\n\n## Beds\n\nThe north bed gets the morning sun.\n']],
})

export async function saveSettings(origin, user, settings) {
  for (const [key, value] of Object.entries(settings)) {
    const response = await fetch(`${origin}/api/fleet/prefs/${key}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user, value }),
    })
    if (!response.ok) throw new Error(`Saving the setting ${key} answered HTTP ${response.status}`)
  }
}

/** Has every device of a person draw chats one way, or as its screen starts on. */
export const drawChats = (origin, user, look) => saveSettings(origin, user, { 'readability-profiles': look ? { default: { chatLook: look } } : {} })

export function writeJson(path, value) { writeFileSync(path, JSON.stringify(value, null, 2) + '\n') }
