import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repo, fingerprint, installed, sessionEnv } from './session.mjs'
import { ensureRuntime as prepareRuntime, runtimeNpmCli } from './runtime.mjs'

// Includes checkout, node_modules, build products, npm and node-gyp caches.
const DISK_CAP_GIB = 10
export async function install(root, { launch = spawn, ensureRuntime = prepareRuntime, measure = diskBytes, timeoutMs = 600_000, pollMs = 2000,
  terminate = child => process.kill(-child.pid, 'SIGKILL'),
} = {}) {
  if (installed(root)) { console.log('Frozen dependencies already prepared.'); return 0 }
  let lastBytes = null
  let peakBytes = 0
  const sampleDisk = phase => {
    let bytes
    try {
      bytes = measure(root)
    } catch (cause) {
      const previous = lastBytes === null ? 'No earlier sample.' : `Last observed usage was ${lastBytes} bytes.`
      throw new Error(`Cannot measure checkout disk usage ${phase}. ${previous} ${cause.message}`, { cause })
    }
    lastBytes = bytes
    peakBytes = Math.max(peakBytes, bytes)
    if (bytes >= DISK_CAP_GIB * 1024 ** 3) {
      throw new Error(`Checkout disk budget exceeded ${phase}. Observed ${bytes} bytes against the ${DISK_CAP_GIB} GiB limit.`)
    }
  }
  sampleDisk('before installation')
  // Refuse checkout dotenv/config conflicts before downloading any tools.
  sessionEnv(root)
  const deadline = Date.now() + timeoutMs
  const runBounded = async (phase, command, args) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('600 second installation budget exceeded')
    sampleDisk(`before ${phase}`)
    const child = launch(command, args, { cwd: root, env: sessionEnv(root), stdio: 'inherit', detached: true })
    let reason = null
    const stop = error => {
      if (reason) return
      reason = error
      // Only this phase's new process group, including lifecycle grandchildren.
      try { terminate(child) } catch { /* already exited */ }
    }
    const timer = setTimeout(() => stop(new Error('600 second installation budget exceeded')), remaining)
    const poll = setInterval(() => {
      try { sampleDisk(`during ${phase}`) } catch (error) { stop(error) }
    }, pollMs)
    try {
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', code => resolve(code ?? 1))
      })
      if (reason) throw reason
      sampleDisk(`after ${phase}`)
      return code
    } finally { clearTimeout(timer); clearInterval(poll) }
  }
  const runtime = await ensureRuntime(root, {
    runBounded: (command, args) => runBounded('runtime preparation', command, args),
  })
  const expected = fingerprint(root)
  const code = await runBounded('npm ci', runtime.node, [runtimeNpmCli(root), 'ci', '--foreground-scripts', '--no-audit', '--no-fund'])
  if (code === 0) {
    if (fingerprint(root) !== expected) throw new Error('Dependency inputs changed during installation')
    writeFileSync(join(root, 'node_modules/.codex-install-receipt'), expected)
    console.log(`Checkout disk usage was ${peakBytes} bytes at the sampled peak and ${lastBytes} bytes after npm ci.`)
  }
  return code
}
function diskBytes(root) {
  const result = spawnSync('du', ['-sk', root], { encoding: 'utf8', timeout: 10_000 })
  const bytes = Number.parseInt(result.stdout, 10) * 1024
  if (!Number.isFinite(bytes)) {
    const outcome = result.error?.message || `exit ${result.signal ?? result.status}`
    const diagnostic = result.stderr?.trim()
    const detail = diagnostic ? ` ${diagnostic}` : ''
    throw new Error(`du -sk returned no usable byte count (${outcome}).${detail}`)
  }
  return bytes
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await install(repo)
