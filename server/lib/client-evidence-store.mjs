// Retained client evidence, split by audience.
//
// A person's CPU windows, triggered profiles and live-perf samples are the
// record of what using the app was like for them. Agent and test browsers
// produce the same kinds of records in far greater volume. With one shared
// budget, a busy hour of test browsers deletes the evening a person spent in the
// app. So each audience has its own directory and byte budget, and trimming one
// never touches the other.
//
//   <baseDir>/client-evidence/human/   default budget 3% of the volume, at most 30 GiB
//   <baseDir>/client-evidence/agent/   default budget a quarter of that, at most 256 MiB
//
// Every name starts with its time and carries the client build it was recorded
// against (9-char sha, or `nosha` when the client did not say):
//   <stamp>-cpu-<sha9>-<tab>.cpuprofile   one rolled CPU window
//   <hour>-live-<sha9>.jsonl              live-perf entries received in that UTC hour
//   <hour>-trig-<sha9>.jsonl              triggered (long-task) profiles received in that hour
// Lexicographic order is therefore age order across kinds, and the builds the
// retained evidence can refer to are read from the names alone.
//
// Retention is derived from the files on disk: no index, manifest or registry.
// The startup listing, plus sizes this process measures after its own writes,
// is the whole state; a restart rebuilds it from disk.
//
// Concurrency. Every write, append and delete of a given file runs under that
// file's lock, so a retry rewriting a window, an append to a segment, the
// startup scan sizing it, and a trim deleting it are serialized. A file's size
// is always re-measured with stat() after the operation, under the lock, and the
// running total moves by (measured - previously known): a rewrite cannot be
// counted twice, and an append to a file the scan has not reached yet still
// counts its old bytes. A trim never deletes a file written in the last
// `recentWriteMs`, so an acknowledged write is not deleted in the same moment.
//
// Nothing heavy runs on the request path. A write measures one file; when a pool
// goes over budget, one trim is queued after the response, single-flight per
// pool. The startup scan is asynchronous and yields between batches.

import { statfsSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const AUDIENCES = Object.freeze(['human', 'agent'])
const GiB = 1024 ** 3
const MiB = 1024 ** 2

function envNumber(name, fallback) {
  const raw = process.env[name]
  if (raw == null || raw === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * The store's default limits on a volume of `totalBytes`: a share of the volume,
 * up to a fixed maximum, so a small server neither fills its disk with evidence
 * nor sits permanently below its free-space floor. A set environment variable
 * wins. A volume that could not be measured (null) gets the maximums.
 *
 * Raw CPU windows of a day are summarized into a daily digest
 * (client-profile-digest.mjs) and are then the first thing to go: they are kept
 * under `rawProfileBudgetBytes`, oldest first, and a window whose day has no
 * digest yet is never deleted by it. 3 GiB is about two days of one person's
 * windows.
 *
 * `minFreeBytes` stops browser recording; `warningMinFreeBytes` anchors the
 * server-data warning and is the recording floor unless that is set separately.
 */
export function clientEvidenceLimits(totalBytes) {
  const total = totalBytes ?? Infinity
  const human = envNumber('TLDA_CLIENT_EVIDENCE_HUMAN_MAX_BYTES', Math.min(30 * GiB, Math.floor(total * 0.03)))
  const warningMinFreeBytes = envNumber('TLDA_CLIENT_EVIDENCE_MIN_FREE_BYTES', Math.min(40 * GiB, Math.floor(total * 0.10)))
  return {
    budgets: {
      human,
      agent: envNumber('TLDA_CLIENT_EVIDENCE_AGENT_MAX_BYTES', Math.min(256 * MiB, Math.floor(human / 4))),
    },
    rawProfileBudgetBytes: envNumber('TLDA_CLIENT_PROFILE_RAW_MAX_BYTES', Math.min(3 * GiB, Math.floor(human * 0.30))),
    minFreeBytes: envNumber('TLDA_BROWSER_RECORDING_MIN_FREE_BYTES', warningMinFreeBytes),
    warningMinFreeBytes,
  }
}

/**
 * Size of the volume that holds `dir`, or will once it is created; null when it
 * cannot be measured.
 */
export function volumeBytes(dir) {
  try {
    const s = statfsSync(dir)
    return s.blocks * s.bsize || null
  } catch (error) {
    return error.code === 'ENOENT' && dirname(dir) !== dir ? volumeBytes(dirname(dir)) : null
  }
}

export function clientEvidenceDirFor(baseDir) {
  return join(baseDir, 'client-evidence')
}

/** Where the daily aggregates of an audience's profiles live: <root>/digests/<audience>/<YYYY-MM-DD>.json */
export function clientProfileDigestDir(baseDir, audience) {
  return join(clientEvidenceDirFor(baseDir), 'digests', audience)
}

const isRawWindow = name => name.endsWith('.cpuprofile')
const isTriggered = name => /-trig-[^-]+\.jsonl$/.test(name)
// Triggered profiles outlast ordinary evidence while they fit in this share of
// their pool. Without a bound they would in time crowd everything else out, and
// each one also keeps its build's source maps.
const TRIGGERED_SHARE = 0.10
const dayOf = name => name.slice(0, 10)

const stampOf = date => date.toISOString().replace(/[:.]/g, '-')
const hourOf = date => stampOf(date).slice(0, 13)

function safeToken(value, fallback, max = 64) {
  const token = String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, max)
  return token || fallback
}

export function shaToken(loadedSha) {
  return typeof loadedSha === 'string' && /^[a-f\d]{9,40}$/.test(loadedSha) ? loadedSha.slice(0, 9) : 'nosha'
}

const PROFILE_BUILD = /-(?:cpu|trig)-([a-f\d]{9}|nosha)(?:[-.])/

/**
 * @param {object} options
 * @param {string} options.baseDir
 * @param {object} [options.limits]          clientEvidenceLimits(); the options below override it
 * @param {{human?: number, agent?: number}} [options.budgets]
 * @param {number} [options.minFreeBytes]
 * @param {number} [options.recentWriteMs]   a trim spares files written this recently
 * @param {object} [options.fs]              node:fs/promises subset; injectable for race tests
 * @param {() => number} [options.now]
 * @param {object} [options.log]
 */
export function createClientEvidenceStore({
  baseDir,
  limits = clientEvidenceLimits(volumeBytes(baseDir)),
  budgets = limits.budgets,
  minFreeBytes = limits.minFreeBytes,
  recentWriteMs = 60_000,
  rawProfileBudgetBytes = limits.rawProfileBudgetBytes,
  fs = fsp,
  now = () => Date.now(),
  log = console,
} = {}) {
  if (!baseDir) throw new Error('client evidence store requires a base directory')
  const root = clientEvidenceDirFor(baseDir)
  // Days already summarized, per audience: read from the digest files.
  async function summarizedDays(audience) {
    try {
      return new Set((await fs.readdir(clientProfileDigestDir(baseDir, audience))).filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).map(n => n.slice(0, 10)))
    } catch (error) {
      if (error?.code === 'ENOENT') return new Set()
      throw error
    }
  }
  const rawBytes = pool => { let n = 0; for (const [name, size] of pool.files) if (isRawWindow(name)) n += size; return n }
  const pools = {}
  for (const audience of AUDIENCES) {
    const max = Number(budgets[audience] ?? limits.budgets[audience])
    if (!(max > 0)) throw new Error(`client evidence budget for ${audience} must be positive`)
    pools[audience] = {
      audience, dir: join(root, audience), maxBytes: max,
      files: new Map(),       // name -> measured size
      lastWrite: new Map(),   // name -> ms of this process's last write
      locks: new Map(),       // name -> tail promise of that file's operations
      total: 0, scanned: false, scanning: null, starting: null, trimming: null,
      written: 0, dropped: 0, rawDropped: 0, refused: 0, lastError: null, lastTrimAt: null,
    }
  }
  let free = { checkedAt: 0, bytes: null, error: null }

  function withFile(pool, name, op) {
    const prior = pool.locks.get(name) || Promise.resolve()
    const run = prior.then(op, op)
    const tail = run.catch(() => {})
    pool.locks.set(name, tail)
    tail.then(() => { if (pool.locks.get(name) === tail) pool.locks.delete(name) })
    return run
  }

  // Re-measure `name` and move the total by the difference from what was known.
  async function remeasure(pool, name) {
    const size = await fs.stat(join(pool.dir, name)).then(s => s.size, e => (e?.code === 'ENOENT' ? null : Promise.reject(e)))
    const known = pool.files.get(name) ?? 0
    if (size === null) {
      if (pool.files.has(name)) { pool.files.delete(name); pool.total -= known }
      return null
    }
    pool.files.set(name, size)
    pool.total += size - known
    return size
  }

  async function scan(pool) {
    if (pool.scanned) return
    if (pool.scanning) return pool.scanning
    pool.scanning = (async () => {
      await fs.mkdir(pool.dir, { recursive: true })
      const dir = await fs.opendir(pool.dir)
      let n = 0
      for await (const entry of dir) {
        if (!entry.isFile() || entry.name.endsWith('.partial')) continue
        // Sized under the file's lock: a write that measured it first already
        // holds the true size, and one that comes after re-measures it.
        if (!pool.files.has(entry.name)) await withFile(pool, entry.name, () => (pool.files.has(entry.name) ? null : remeasure(pool, entry.name)))
        if (++n % 500 === 0) await new Promise(resolve => setImmediate(resolve))
      }
      pool.scanned = true
    })().finally(() => { pool.scanning = null })
    return pool.scanning
  }

  async function freeBytes() {
    const t = now()
    if (free.checkedAt && t - free.checkedAt < 30_000) return free
    try {
      // Measure the store's own directory, which must exist to be measured.
      await fs.mkdir(root, { recursive: true })
      const s = await fs.statfs(root)
      free = { checkedAt: t, bytes: s.bavail * s.bsize, error: null }
    } catch (error) {
      free = { checkedAt: t, bytes: null, error: error.message }
    }
    return free
  }

  async function admit(pool, bytes) {
    const f = await freeBytes()
    const observed = new Date(f.checkedAt).toISOString()
    let error = null
    if (f.bytes === null) {
      error = Object.assign(new Error(`free space on the volume holding ${root} is unknown (statfs at ${observed}: ${f.error}); client evidence does not write without measuring it`), { code: 'CLIENT_EVIDENCE_DISK_UNKNOWN' })
    } else if (f.bytes - bytes < minFreeBytes) {
      error = Object.assign(new Error(`volume holding ${root} had ${f.bytes} bytes free at ${observed}; client evidence keeps at least ${minFreeBytes} free`), { code: 'CLIENT_EVIDENCE_DISK_FLOOR' })
    }
    if (error) {
      pool.refused += 1
      pool.lastError = error.message
      throw error
    }
    await fs.mkdir(pool.dir, { recursive: true })
  }

  const trimmable = pool => (pool.total > pool.maxBytes && pool.files.size > 1) || rawBytes(pool) > rawProfileBudgetBytes

  function scheduleTrim(pool) {
    if (!trimmable(pool) || pool.trimming) return
    pool.trimming = new Promise(resolve => setImmediate(resolve))
      .then(() => trim(pool))
      .catch(error => { pool.lastError = `trim: ${error.message}`; log.log?.(`[client-evidence] ${pool.audience} trim failed: ${error.message}`); return 0 })
      .then(dropped => {
        pool.trimming = null
        // Re-arm only when this pass made progress: files spared as recent stay
        // over budget until a later write re-queues the trim.
        if (dropped > 0) scheduleTrim(pool)
      })
  }

  async function dropFile(pool, name) {
    let done = false
    await withFile(pool, name, async () => {
      if (now() - (pool.lastWrite.get(name) ?? -Infinity) < recentWriteMs) return
      await fs.rm(join(pool.dir, name), { force: true })
      const known = pool.files.get(name) ?? 0
      if (pool.files.delete(name)) { pool.total -= known; pool.dropped += 1; done = true }
      pool.lastWrite.delete(name)
    })
    return done
  }

  // Raw windows over their budget (or, under disk pressure, down to `target`):
  // oldest first, and only those whose day has been summarized.
  async function trimRaw(pool, target = rawProfileBudgetBytes) {
    let raw = rawBytes(pool)
    if (raw <= target) return 0
    // Over budget with nothing summarized yet is the normal state until the
    // day's digest runs; look again at most once a minute, not on every write.
    if (target === rawProfileBudgetBytes && now() - (pool.lastRawTrimAt ?? -Infinity) < 60_000) return 0
    pool.lastRawTrimAt = now()
    const summarized = await summarizedDays(pool.audience)
    let dropped = 0
    for (const name of [...pool.files.keys()].filter(isRawWindow).sort()) {
      if (raw <= target) break
      if (!summarized.has(dayOf(name))) continue
      const size = pool.files.get(name) ?? 0
      if (await dropFile(pool, name)) { raw -= size; dropped += 1; pool.rawDropped += 1 }
    }
    return dropped
  }

  // The oldest of `names` whose removal brings them within `bytes`.
  function overShare(pool, names, bytes) {
    let held = names.reduce((sum, name) => sum + (pool.files.get(name) ?? 0), 0)
    return names.filter(name => {
      if (held <= bytes) return false
      held -= pool.files.get(name) ?? 0
      return true
    })
  }

  // Oldest first, except that triggered profiles go last. Raw windows and
  // triggered profiles beyond their own share go before anything else.
  function trimOrder(pool, names) {
    const triggered = names.filter(isTriggered)
    const first = [...overShare(pool, names.filter(isRawWindow), rawProfileBudgetBytes),
      ...overShare(pool, triggered, pool.maxBytes * TRIGGERED_SHARE)]
    return new Set([...first, ...names.filter(name => !isTriggered(name)), ...triggered])
  }

  async function trim(pool) {
    await scan(pool)
    let dropped = await trimRaw(pool)
    const names = [...pool.files.keys()].sort()
    const newest = names.at(-1)
    // Never the newest, and never one written in the last recentWriteMs.
    for (const name of trimOrder(pool, names)) {
      if (pool.total <= pool.maxBytes) break
      if (name === newest) continue
      if (now() - (pool.lastWrite.get(name) ?? -Infinity) < recentWriteMs) continue
      await withFile(pool, name, async () => {
        if (now() - (pool.lastWrite.get(name) ?? -Infinity) < recentWriteMs) return
        await fs.rm(join(pool.dir, name), { force: true })
        const known = pool.files.get(name) ?? 0
        if (pool.files.delete(name)) { pool.total -= known; pool.dropped += 1; dropped += 1 }
        pool.lastWrite.delete(name)
      })
    }
    pool.lastTrimAt = new Date(now()).toISOString()
    return dropped
  }

  function poolFor(audience) {
    const pool = pools[audience]
    if (!pool) throw new Error(`unknown client evidence audience ${JSON.stringify(audience)}; expected one of ${AUDIENCES.join(', ')}`)
    return pool
  }

  async function put(audience, name, bytes, op) {
    const pool = poolFor(audience)
    try {
      await admit(pool, bytes)
    } catch (error) {
      if (error?.code !== 'CLIENT_EVIDENCE_DISK_FLOOR') throw error
      // Raw CPU windows are what fills the disk, so under disk pressure free
      // all already-summarized raw windows down to 0 and re-measure free space
      // before refusing any write (raw window, live-perf, or triggered profile).
      await scan(pool)
      if (await trimRaw(pool, 0) === 0) throw error
      free = { checkedAt: 0, bytes: null, error: null }
      await admit(pool, bytes)
    }
    const size = await withFile(pool, name, async () => {
      try {
        await op(join(pool.dir, name))
      } catch (error) {
        pool.lastError = `${name}: ${error.message}`
        throw error
      }
      pool.lastWrite.set(name, now())
      return remeasure(pool, name)
    })
    pool.written += 1
    scheduleTrim(pool)
    return { audience, file: join(pool.dir, name), bytes, fileBytes: size }
  }

  function appendSegment(kind) {
    return ({ audience, at, loadedSha, text }) => put(audience, `${hourOf(at)}-${kind}-${shaToken(loadedSha)}.jsonl`, Buffer.byteLength(text),
      file => fs.appendFile(file, text))
  }

  return {
    root,
    /** One rolled CPU window. A retry of the same window rewrites the same file. */
    async writeProfileWindow({ audience, at, tab, loadedSha, serialized }) {
      const name = `${stampOf(at)}-cpu-${shaToken(loadedSha)}-${safeToken(tab, 'tab')}.cpuprofile`
      const bytes = Buffer.byteLength(serialized)
      return put(audience, name, bytes, file => fs.writeFile(file, serialized))
    },
    /** Live-perf lines (serialized, newline-terminated) of ONE client build. */
    appendLive: appendSegment('live'),
    /** Triggered profile lines (serialized, newline-terminated) of ONE client build. */
    appendTriggeredProfile: appendSegment('trig'),
    /** Trigger an immediate trim pass (e.g. right after a daily profile digest lands). */
    async trimNow(audience = 'human') {
      const pool = poolFor(audience)
      pool.lastRawTrimAt = -Infinity
      return trim(pool)
    },
    /** Begin the startup scan of both pools; returns at once. */
    start() {
      for (const pool of Object.values(pools)) {
        pool.starting = scan(pool).then(() => scheduleTrim(pool)).catch(error => {
          pool.lastError = `scan: ${error.message}`
          log.log?.(`[client-evidence] ${pool.audience} scan failed: ${error.message}`)
        })
      }
    },
    /** Wait for scans, trims and file operations in flight (tests, shutdown). */
    async settle() {
      for (const pool of Object.values(pools)) {
        if (pool.starting) await pool.starting
        if (pool.scanning) await pool.scanning
        while (pool.trimming) await pool.trimming
        await Promise.all([...pool.locks.values()])
      }
    },
    /**
     * The builds whose source maps retained profiles need, from names alone: the
     * short shas named, and how many profiles name no build at all. Live samples
     * hold no stack frames, so they need no maps and are not counted.
     */
    profileReferences() {
      const shas = new Set()
      let unattributed = 0
      for (const pool of Object.values(pools)) {
        for (const name of pool.files.keys()) {
          const m = name.match(PROFILE_BUILD)
          if (!m) continue
          if (m[1] === 'nosha') unattributed += 1
          else shas.add(m[1])
        }
      }
      return { shortShas: shas, unattributed, complete: Object.values(pools).every(p => p.scanned) }
    },
    snapshot() {
      return {
        root, minFreeBytes, recentWriteMs,
        free: { bytes: free.bytes, checkedAt: free.checkedAt ? new Date(free.checkedAt).toISOString() : null, error: free.error },
        pools: Object.fromEntries(Object.values(pools).map(p => [p.audience, {
          dir: p.dir, maxBytes: p.maxBytes, bytes: p.total, files: p.files.size, scanned: p.scanned,
          rawProfileBytes: rawBytes(p), rawProfileBudgetBytes,
          written: p.written, dropped: p.dropped, rawDropped: p.rawDropped, refused: p.refused, lastError: p.lastError, lastTrimAt: p.lastTrimAt,
        }])),
      }
    },
  }
}
