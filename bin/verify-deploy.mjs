#!/usr/bin/env node
// Fast, strictly read-only post-deploy smoke verification for `testing`.
//
// Usage:
//   node bin/verify-deploy.mjs <expected-sha> [options]
//
// Options:
//   --origin <url>         Served origin (default: TLDA_VERIFY_ORIGIN or daemon.yaml environments.values.<env>.database)
//   --env <name>           Daemon environment name (default: testing)
//   --current-link <path>  Daemon runtime symlink (default: daemon.yaml runtimeRoot or $TLDA_DEPLOY_DIR/<env>-current or ~/work/deploy/<env>-current)
//   --daemon-log <path>    Daemon log with boot stamp (default: ~/.config/tlda/fleet-daemon.<env>.log)
//   --timeout-ms <ms>      Per-request HTTP timeout (default: 10000)
//   --max-assets <n>       Max served JS/CSS assets to GET (default: 20)
//   --skip-daemon          Skip local daemon symlink/log/process checks
//   --allow-dirty          Allow dirty=true in /api/build-info
//   --json                 Emit structured JSON output
//
// Never mutates any live document, daemon state, or server state.
// Exit 0 only when every check passes; exit 1 on verification failure; exit 2 on usage error.
import { execFileSync } from 'node:child_process'
import { readFileSync, readlinkSync, readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { restartScope } from '../scripts/restart-scope.mjs'

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i

export function readDaemonEnvConfig(envName, configDir = join(homedir(), '.config', 'tlda')) {
  const file = join(configDir, 'daemon.yaml')
  try {
    const parsed = parseYaml(readFileSync(file, 'utf8'))
    const entry = parsed?.environments?.values?.[envName]
    if (!entry || typeof entry !== 'object') return null
    return {
      origin: typeof entry.database === 'string' && entry.database.trim() ? entry.database.trim() : null,
      runtimeRoot: typeof entry.runtimeRoot === 'string' && entry.runtimeRoot.trim() ? entry.runtimeRoot.trim() : null,
    }
  } catch {
    return null
  }
}

export function defaultCurrentLink(envName, envConfig = null, env = process.env, home = homedir()) {
  if (envConfig?.runtimeRoot) return envConfig.runtimeRoot
  if (env.TLDA_DEPLOY_DIR) return join(env.TLDA_DEPLOY_DIR, `${envName}-current`)
  return join(home, 'work', 'deploy', `${envName}-current`)
}

export function shaMatches(expected, observed) {
  if (typeof expected !== 'string' || typeof observed !== 'string') return false
  const exp = expected.trim().toLowerCase()
  const obs = observed.trim().toLowerCase()
  if (!HEX_SHA_RE.test(exp) || !HEX_SHA_RE.test(obs)) return false
  return exp.length === 40 && obs.length === 40 ? exp === obs : obs.startsWith(exp)
}

function resolveCanonicalSha(input, repoRoot) {
  if (/^[0-9a-f]{40}$/i.test(input)) return input.toLowerCase()
  try {
    const resolved = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', `${input}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().toLowerCase()
    if (/^[0-9a-f]{40}$/.test(resolved)) return resolved
  } catch { /* fall back to literal prefix check when sha is not local */ }
  return input.toLowerCase()
}

export function extractServedAssets(html) {
  const urls = new Set()
  const tagRe = /<(?:script|link)\b[^>]*\b(?:src|href)="(\/assets\/[^"?#]+\.(?:js|mjs|css))(?:\?[^"]*)?"[^>]*>/gi
  let match
  while ((match = tagRe.exec(String(html || '')))) {
    urls.add(match[1])
  }
  return [...urls]
}

export function parseLatestRuntimeStamp(logText) {
  const lines = String(logText || '').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^(?:\S+\s+)?\[daemon\]\s+tlda-runtime sha=([0-9a-f]{7,40})\s+root=(\S+)\s+env=(\S+)/i)
    if (m) return { sha: m[1].toLowerCase(), root: m[2], env: m[3], line: lines[i].trim() }
  }
  return null
}

function defaultProcessList() {
  return execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
}

function findDaemonProcesses(psOutput, currentLink, envName, expectedSha) {
  const needles = [currentLink, `testing-releases/${expectedSha}`, `fleet-daemon.mjs`].filter(Boolean)
  return String(psOutput || '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => line.includes('fleet-daemon.mjs') && (
      line.includes(currentLink) ||
      line.includes(`${envName}-current`) ||
      line.includes(`${envName}-releases/`) ||
      needles.slice(0, 2).some(n => line.includes(n))
    ))
    .map(line => {
      const m = line.match(/^(\d+)\s+(\d+)\s+(.*)$/)
      return m ? { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] } : { pid: null, ppid: null, command: line }
    })
}

function readDaemonLockForPid(configDir, pid) {
  if (!pid || !existsSync(configDir)) return null
  for (const name of readdirSync(configDir)) {
    if (!name.startsWith('fleet-daemon.') || !name.endsWith('.lock')) continue
    try {
      const text = readFileSync(join(configDir, name), 'utf8').trim()
      if (!text) continue
      const data = JSON.parse(text)
      if (data?.pid === pid) return { file: join(configDir, name), ...data }
    } catch { /* ignore stale or multi-record lock files */ }
  }
  return null
}

// A machine keeps its daemon, and its whole release, through an update that
// changes nothing in them (scripts/restart-scope.mjs). Returns why an older
// revision is the right one here, or null.
function keptAt(observed, expected, part, scopeImpl) {
  try {
    if (scopeImpl({ running: observed, candidate: expected, part }).restart) return null
    return `kept at ${observed}: ${expected} changes nothing in the ${part}`
  } catch { return null }
}

async function fetchWithTimeout(fetchImpl, url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)
  try {
    return await fetchImpl(url, { method: 'GET', redirect: 'follow', signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

export async function verifyDeploy({
  expectedSha,
  origin,
  envName = 'testing',
  currentLink = defaultCurrentLink(envName),
  daemonLog = join(homedir(), '.config', 'tlda', `fleet-daemon.${envName}.log`),
  configDir = join(homedir(), '.config', 'tlda'),
  timeoutMs = 10_000,
  maxAssets = 20,
  skipDaemon = false,
  allowDirty = false,
  fetchImpl = fetch,
  readlinkImpl = readlinkSync,
  readFileImpl = readFileSync,
  psImpl = defaultProcessList,
  lockLookupImpl = readDaemonLockForPid,
  scopeImpl = question => restartScope({ dir: resolve(fileURLToPath(import.meta.url), '..', '..'), ...question }),
  observedAt = new Date().toISOString(),
}) {
  if (typeof origin !== 'string' || !origin.trim()) {
    throw new Error('origin is required (pass --origin <url>, set TLDA_VERIFY_ORIGIN, or declare environments.values.<env>.database in daemon.yaml)')
  }
  const base = origin.trim().replace(/\/+$/, '')
  const checks = []
  const record = (name, ok, detail, evidence = {}) => checks.push({ name, ok, detail, evidence })

  // 1. /api/build-info
  const buildInfoUrl = `${base}/api/build-info`
  try {
    const res = await fetchWithTimeout(fetchImpl, buildInfoUrl, timeoutMs)
    const bodyText = await res.text()
    let data = null
    try { data = JSON.parse(bodyText) } catch { /* reported below */ }
    const observedSha = data?.gitSha ?? data?.sha ?? null
    const dirtyOk = allowDirty || data?.dirty === false
    const ok = res.ok && data != null && data.ok !== false && shaMatches(expectedSha, observedSha) && dirtyOk
    const detail = ok
      ? `gitSha=${observedSha} dirty=${data.dirty} ref=${data.ref ?? '?'} builtAt=${data.builtAt ?? '?'}`
      : `expected=${expectedSha}, observed=${observedSha ?? '(missing)'}, dirty=${data?.dirty ?? '(missing)'}, status=${res.status}, url=${buildInfoUrl}, body=${bodyText.slice(0, 400)}`
    record('server.build-info', ok, detail, { url: buildInfoUrl, status: res.status, observedSha, dirty: data?.dirty ?? null, builtAt: data?.builtAt ?? null })
  } catch (error) {
    record('server.build-info', false, `request failed for ${buildInfoUrl}: ${error?.message || error}`, { url: buildInfoUrl })
  }

  // 2. /api/health
  const healthUrl = `${base}/api/health`
  try {
    const res = await fetchWithTimeout(fetchImpl, healthUrl, timeoutMs)
    const bodyText = await res.text()
    let data = null
    try { data = JSON.parse(bodyText) } catch { /* reported below */ }
    const brokerOk = data?.broker === undefined || data.broker === 'up'
    const diskOk = data?.disk?.status === undefined || data.disk.status === 'ok'
    const ok = res.ok && data?.ok === true && data?.store === 'up' && brokerOk && diskOk
    const quietNote = data?.quietWindow?.active ? ` quietWindow=active(${data.quietWindow.local ?? data.quietWindow.evaluatedAt})` : ' quietWindow=inactive'
    const detail = ok
      ? `ok=true store=${data.store} broker=${data.broker ?? '(n/a)'} disk=${data.disk?.status ?? '(n/a)'}${quietNote} machines=${JSON.stringify(data.machines ?? [])}`
      : `expected ok=true,store=up,broker=up,disk=ok; status=${res.status}, url=${healthUrl}, body=${bodyText.slice(0, 300)}`
    record('server.health', ok, detail, {
      url: healthUrl,
      status: res.status,
      store: data?.store ?? null,
      broker: data?.broker ?? null,
      diskStatus: data?.disk?.status ?? null,
      quietWindowActive: Boolean(data?.quietWindow?.active),
      machines: data?.machines ?? null,
    })
  } catch (error) {
    record('server.health', false, `request failed for ${healthUrl}: ${error?.message || error}`, { url: healthUrl })
  }

  // 3. Local daemon symlink, boot stamp, and running process
  if (!skipDaemon) {
    try {
      const target = String(readlinkImpl(currentLink))
      const symlinkSha = basename(target)
      const kept = shaMatches(expectedSha, symlinkSha) ? null : keptAt(symlinkSha, expectedSha, 'release', scopeImpl)
      const ok = shaMatches(expectedSha, symlinkSha) || Boolean(kept)
      record('daemon.symlink', ok,
        ok ? `${currentLink} -> ${target}${kept ? ` (${kept})` : ''}` : `expected=${expectedSha}, observed=${symlinkSha} (${currentLink} -> ${target})`,
        { currentLink, target, symlinkSha })
    } catch (error) {
      record('daemon.symlink', false, `cannot read symlink ${currentLink}: ${error?.message || error}`, { currentLink })
    }

    try {
      const text = readFileImpl(daemonLog, 'utf8')
      const stamp = parseLatestRuntimeStamp(text)
      const kept = !stamp || shaMatches(expectedSha, stamp.sha) ? null : keptAt(stamp.sha, expectedSha, 'daemon', scopeImpl)
      const ok = stamp != null && (shaMatches(expectedSha, stamp.sha) || Boolean(kept)) && stamp.env === envName
      const detail = ok
        ? `stamp=${stamp.sha} env=${stamp.env} root=${stamp.root}${kept ? ` (${kept})` : ''}`
        : stamp
          ? `expected sha=${expectedSha} env=${envName}, observed sha=${stamp.sha} env=${stamp.env} root=${stamp.root} in ${daemonLog}`
          : `no "tlda-runtime sha=" boot stamp found in ${daemonLog}`
      record('daemon.boot-stamp', ok, detail, { daemonLog, stamp })
    } catch (error) {
      record('daemon.boot-stamp', false, `cannot read daemon log ${daemonLog}: ${error?.message || error}`, { daemonLog })
    }

    try {
      const procs = findDaemonProcesses(psImpl(), currentLink, envName, expectedSha)
      if (!procs.length) {
        record('daemon.process', false, `no running fleet-daemon.mjs process matched ${currentLink} or ${envName}-releases/`, { currentLink, envName })
      } else {
        const proc = procs[0]
        const lock = lockLookupImpl(configDir, proc.pid)
        const lockInstall = lock?.installPath ?? null
        const lockSha = lockInstall?.split(`${envName}-releases/`)[1]?.split('/')[0] ?? ''
        const lockOk = !lockInstall || shaMatches(expectedSha, lockSha) || Boolean(lockSha && keptAt(lockSha, expectedSha, 'daemon', scopeImpl))
        const ok = procs.length === 1 && lockOk
        const detail = ok
          ? `pid=${proc.pid} ppid=${proc.ppid} installPath=${lockInstall ?? '(no matching lock file)'} cmd=${proc.command}`
          : `expected 1 running daemon at ${expectedSha}; found ${procs.length} process(es): ${JSON.stringify(procs)}${lockInstall ? `; lock installPath=${lockInstall}` : ''}`
        record('daemon.process', ok, detail, { processes: procs, lockInstallPath: lockInstall })
      }
    } catch (error) {
      record('daemon.process', false, `process check failed: ${error?.message || error}`)
    }
  }

  // 4. Read-only served-app HTML and referenced /assets/* health
  const rootUrl = `${base}/`
  try {
    const res = await fetchWithTimeout(fetchImpl, rootUrl, timeoutMs)
    const html = await res.text()
    const assets = extractServedAssets(html).slice(0, maxAssets)
    const htmlOk = res.ok && html.includes('id="root"') && assets.length > 0
    if (!htmlOk) {
      record('served.app-assets', false,
        `status=${res.status} hasRoot=${html.includes('id="root"')} assetCount=${assets.length} url=${rootUrl} body=${html.slice(0, 200)}`,
        { url: rootUrl, status: res.status, assetCount: assets.length })
    } else {
      const failures = []
      let checked = 0
      for (const assetPath of assets) {
        const assetUrl = `${base}${assetPath}`
        try {
          const assetRes = await fetchWithTimeout(fetchImpl, assetUrl, timeoutMs)
          const contentType = assetRes.headers.get('content-type') || ''
          const buf = await assetRes.arrayBuffer()
          checked++
          const isJs = /\.m?js$/i.test(assetPath)
          const isCss = /\.css$/i.test(assetPath)
          const mimeOk = isJs ? /javascript|ecmascript/i.test(contentType) : isCss ? /css/i.test(contentType) : true
          if (!assetRes.ok || buf.byteLength === 0 || !mimeOk) {
            failures.push(`${assetPath}: status=${assetRes.status} bytes=${buf.byteLength} contentType=${contentType}`)
          }
        } catch (error) {
          failures.push(`${assetPath}: ${error?.message || error}`)
        }
      }
      const ok = failures.length === 0
      record('served.app-assets', ok,
        ok ? `root=200 id="root" present; ${checked}/${assets.length} referenced asset(s) returned 200 with expected MIME`
          : `root=200 id="root" present; ${failures.length}/${assets.length} asset(s) failed: ${failures.join('; ')}`,
        { url: rootUrl, checked, total: assets.length, failures })
    }
  } catch (error) {
    record('served.app-assets', false, `request failed for ${rootUrl}: ${error?.message || error}`, { url: rootUrl })
  }

  return { ok: checks.every(c => c.ok), observedAt, expectedSha, origin: base, envName, checks }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      origin: { type: 'string' },
      env: { type: 'string', default: 'testing' },
      'current-link': { type: 'string' },
      'daemon-log': { type: 'string' },
      'timeout-ms': { type: 'string', default: '10000' },
      'max-assets': { type: 'string', default: '20' },
      'skip-daemon': { type: 'boolean', default: false },
      'allow-dirty': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  })
  const rawSha = positionals[0]
  if (!rawSha || !HEX_SHA_RE.test(rawSha)) {
    console.error('Usage: node bin/verify-deploy.mjs <expected-sha> [--origin <url>] [--env <name>] [--current-link <path>] [--daemon-log <path>] [--skip-daemon] [--allow-dirty] [--json]')
    process.exit(2)
  }
  const configDir = process.env.TLDA_CONFIG_DIR || join(homedir(), '.config', 'tlda')
  const envConfig = readDaemonEnvConfig(values.env, configDir)
  const origin = values.origin || process.env.TLDA_VERIFY_ORIGIN || envConfig?.origin || ''
  if (!origin) {
    console.error(`No origin configured for env=${values.env}. Pass --origin <url>, set TLDA_VERIFY_ORIGIN, or declare environments.values.${values.env}.database in ${join(configDir, 'daemon.yaml')}.`)
    process.exit(2)
  }
  const repoRoot = resolve(fileURLToPath(import.meta.url), '..', '..')
  const expectedSha = resolveCanonicalSha(rawSha, repoRoot)
  const result = await verifyDeploy({
    expectedSha,
    origin,
    envName: values.env,
    currentLink: values['current-link'] || defaultCurrentLink(values.env, envConfig),
    daemonLog: values['daemon-log'] || join(configDir, `fleet-daemon.${values.env}.log`),
    configDir,
    timeoutMs: Number(values['timeout-ms']),
    maxAssets: Number(values['max-assets']),
    skipDaemon: values['skip-daemon'],
    allowDirty: values['allow-dirty'],
  })
  if (values.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`${result.ok ? 'OK' : 'FAILED'}: deploy smoke verification for ${result.expectedSha} on ${result.origin} (env=${result.envName}, observed=${result.observedAt})`)
    for (const c of result.checks) {
      console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}: ${c.detail}`)
    }
  }
  process.exit(result.ok ? 0 : 1)
}
