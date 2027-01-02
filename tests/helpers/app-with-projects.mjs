// tlda's own server on a free port with an empty store, and projects in it, for
// tests that look at a page in the real app.
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')

async function freePort() {
  const s = net.createServer()
  await new Promise(r => s.listen(0, '127.0.0.1', r))
  const { port } = s.address()
  await new Promise(r => s.close(r))
  return port
}

export async function startServer(dir, cleanups) {
  const port = await freePort()
  const config = join(dir, 'config')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'server.yaml'), '{}\n')
  writeFileSync(join(config, 'daemon.yaml'), [
    'environments:',
    '  default: local',
    '  values:',
    '    local:',
    `      database: http://127.0.0.1:${port}`,
    `      store: http://127.0.0.1:${port}`,
    '      licenseKey: ""',
    '',
  ].join('\n'))
  const serverEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    TLDA_TLS_CERT: join(dir, 'no-tls', 'cert.pem'),
    TLDA_TLS_KEY: join(dir, 'no-tls', 'key.pem'),
    PROJECTS_DIR: join(dir, 'projects'),
    TLDA_FLEET_DB: join(dir, 'fleet.db'),
    TLDA_SOURCE_BINDING_REGISTRY_PATH: join(dir, 'bindings.json'),
    TLDA_DEV_SERVER: '1',
    TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
    TLDA_CONFIG_DIR: config,
    TLDA_ENV: 'local',
    TLDA_FLEET_SERVER: `http://127.0.0.1:${port}`,
    TLDA_SELF_BASE_URL: `http://127.0.0.1:${port}`,
  }
  // This is a server process, not a fleet agent: don't inherit the caller's
  // FLEET_ID into the server's build worker.
  delete serverEnv.FLEET_ID
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: ROOT,
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  cleanups.push(() => new Promise(resolve => {
    if (child.exitCode != null) return resolve()
    child.once('exit', resolve)
    child.kill('SIGTERM')
  }))
  for (const deadline = Date.now() + 90_000; !output.includes('Unified server running');) {
    if (child.exitCode != null || Date.now() > deadline) {
      throw new Error(`server did not start: ${output.slice(-3000)}`)
    }
    await new Promise(r => setTimeout(r, 50))
  }
  return { base: `http://127.0.0.1:${port}`, output: () => output }
}

export async function apiJson(base, method, path, body) {
  const resp = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await resp.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON response body; caller inspects text */ }
  return { status: resp.status, text, json }
}

async function waitForBuild(base, name, prevBuiltAt, output) {
  for (const deadline = Date.now() + 180_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 350))) {
    const info = (await apiJson(base, 'GET', `/api/projects/${encodeURIComponent(name)}`)).json
    if (!info) continue
    if (info.buildStatus === 'failed' || info.buildStatus === 'error') {
      throw new Error(`${name} build ${info.buildStatus}: ${output().slice(-3000)}`)
    }
    const stamp = info.lastBuild || info.sourceRevision || ''
    if (info.buildStatus === 'success' && stamp && stamp !== prevBuiltAt) {
      return { stamp, sourceRevision: info.sourceRevision }
    }
  }
  throw new Error(`${name} did not finish building in time: ${output().slice(-3000)}`)
}

/** A project with these files, built, and the app that has it. */
export async function makeProject({ base, output }, name, files, { title = name, root = [...files.keys()][0], roots = [root], format } = {}) {
  const made = await apiJson(base, 'POST', '/api/projects', { name, title, documentRoots: roots.map(path => ({ path, format })) })
  if (made.status !== 201) throw new Error(`${name} was not made: ${made.text}`)
  const sent = await apiJson(base, 'POST', `/api/projects/${encodeURIComponent(name)}/source-room/files`, { sourceManifest: [...files.keys()], expectedRevision: null, editedBy: 'browser-test',
    files: [...files].map(([path, bytes]) => ({ path, encoding: 'base64', content: Buffer.from(bytes).toString('base64') })) })
  if (sent.status !== 202) throw new Error(`${name} did not get its files: ${sent.text}`)
  await waitForBuild(base, name, '', output)
}
