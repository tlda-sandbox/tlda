// A complete, private copy of tlda: the message broker and the server, run from
// a built checkout with empty data, configured by the app's own `tlda config
// init` and self-host setup. Everything listens on this machine only, and
// stop() ends every process it started.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function unusedPorts(count) {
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

export async function startCopy({ appDir, dir, natsServer = 'nats-server' }) {
  const configDir = join(dir, 'config')
  for (const sub of ['config', 'projects', 'uploads', 'home']) mkdirSync(join(dir, sub), { recursive: true })
  const [port, brokerPort, brokerWsPort] = await unusedPorts(3)
  const origin = `http://127.0.0.1:${port}`
  // Built from nothing, so no setting or credential of the caller reaches it.
  const env = {
    PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: join(dir, 'home'), TMPDIR: process.env.TMPDIR || '/tmp',
    TLDA_CONFIG_DIR: configDir, TLDA_FLEET_DB: join(configDir, 'fleet.db'),
    PROJECTS_DIR: join(dir, 'projects'), TLDA_UPLOAD_DIR: join(dir, 'uploads'),
    HOST: '127.0.0.1', PORT: String(port),
    GIT_AUTHOR_NAME: 'release-checks', GIT_AUTHOR_EMAIL: 'checks@example.test',
    GIT_COMMITTER_NAME: 'release-checks', GIT_COMMITTER_EMAIL: 'checks@example.test',
  }
  const setup = args => execFileSync(process.execPath, args, {
    cwd: appDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, TLDA_PUBLIC_ORIGIN: origin, TLDA_MACHINE_ID: 'checks', TLDA_BROKER_PORT: String(brokerPort), TLDA_BROKER_WS_PORT: String(brokerWsPort) },
  })
  setup(['cli/tlda.mjs', 'config', 'init'])
  setup(['scripts/configure-selfhost-fly.mjs'])

  const groups = []
  const launch = (name, command, args, extraEnv = {}) => {
    const log = openSync(join(dir, `${name}.log`), 'a')
    const child = spawn(command, args, { cwd: appDir, detached: true, stdio: ['ignore', log, log], env: { ...env, ...extraEnv } })
    groups.push(child.pid)
    return child
  }
  const stop = async () => {
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      for (const group of groups) { try { process.kill(-group, signal) } catch { /* already gone */ } }
      if (signal === 'SIGTERM') await sleep(1500)
    }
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
    return { origin, port, dir, appDir, configDir, stop, tail, groups, addresses }
  } catch (error) {
    await stop()
    throw error
  }
}

/** A one-page document, so the app opens the way it does for a reader. */
export async function createDocument(origin, name = 'garden-notes') {
  const post = async (path, body) => {
    const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`)
    return response.json()
  }
  await post('/api/projects', { name, title: 'Garden notes', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  await post(`/api/projects/${name}/source-room/files`, {
    sourceManifest: ['main.md'], expectedRevision: null, editedBy: 'release-checks',
    files: [{ path: 'main.md', content: '# Garden notes\n\nA short page for the release checks to open.\n\n## Beds\n\nThe north bed gets the morning sun.\n' }],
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
  throw new Error(`The one-page document did not build; its build status is ${status}.`)
}

export async function saveSettings(origin, user, settings) {
  for (const [key, value] of Object.entries(settings)) {
    const response = await fetch(`${origin}/api/fleet/prefs/${key}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user, value }),
    })
    if (!response.ok) throw new Error(`Saving the setting ${key} answered HTTP ${response.status}`)
  }
}

export function writeJson(path, value) { writeFileSync(path, JSON.stringify(value, null, 2) + '\n') }
