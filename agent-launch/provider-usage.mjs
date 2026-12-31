// Remaining allowance per seat a launch on this machine can use, read from each
// provider with the login the launch itself would use (launch-credentials.mjs).
//
// A token is read where it already is and never refreshed. A failed check
// supplies no allowance. An earlier reading can still cover an active
// window. A provider's response body and credentials stay private.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeAccountTokens, codexHomeFor } from './launch-credentials.mjs'
import { claudeAccounts, defaultClaudeAccount } from './claude-center.mjs'
import { sharedWindowUsedUp } from '../shared/spawn-model-options.mjs'
import { jwtExpiresAt, readClaudeTokenFile, tokenFileVersion } from './claude-token-file.mjs'

const DEFAULT_TIMEOUT_MS = 5_000
// `muse usage --json` is a local process, not an HTTP call: measured on the
// Mini at load 28 it took 3.9-5.8 s, so the 5 s HTTP bound killed it about
// half the time. Nothing waits on a refresh any more, so it gets room.
const MUSE_USAGE_TIMEOUT_MS = 20_000
const MUSE_NO_USAGE_REASON = "Muse's server sent no usage data this time"
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage?at_wall=1&skip_spend=1'
const CLAUDE_POLL_MS = 5 * 60_000
const CLAUDE_BACKOFF_MS = 10 * 60_000
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const AGY_USAGE_TIMEOUT_MS = 15_000
const AGY_KEYRING_REASON = 'logged in via Keychain; usage unknown'
// The Keychain service agy's keyring login lives under (measured on the
// Mini: the `gemini` generic-password item's modification tracks agy's
// keyringAuth log lines). Presence is asked without `-w`, so no secret is
// ever read here.
const AGY_KEYCHAIN_SERVICE = 'gemini'

/** A seat is exhausted when a window every model shares is used up, or its provider says so. */
function seat(base, { windows = [], limitReached = false, plan = null, now }) {
  const exhausted = limitReached || sharedWindowUsedUp(windows)
  return { ...base, status: exhausted ? 'exhausted' : 'ok', windows, ...(plan ? { plan } : {}), observedAt: now }
}
const unknown = (base, reason, now) => ({ ...base, status: 'unknown', reason, observedAt: now })

async function fetchJson(ctx, url, headers) {
  let res
  try {
    res = await ctx.fetchFn(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(ctx.timeoutMs),
    })
  } catch (e) {
    return { ok: false, status: 0, timedOut: e?.name === 'TimeoutError', json: null }
  }
  let json = null
  try { json = JSON.parse(await res.text()) } catch { json = null }
  return { ok: !!res.ok, status: res.status || 0, json, retryAfter: res.headers?.get?.('retry-after') }
}

function httpReason(res) {
  if (res.status === 0) return `provider unreachable (${res.timedOut ? 'timed out' : 'network error'})`
  if (res.status === 401) return 'login expired'
  if (res.status === 403) return 'this login cannot read usage (HTTP 403)'
  if (res.status === 429) return 'provider rate-limited this check (HTTP 429)'
  return `provider returned HTTP ${res.status}`
}

const nonEmpty = value => (typeof value === 'string' && value ? value : null)

function jwtExpired(token, nowMs) {
  const expiresAt = jwtExpiresAt(token)
  return expiresAt !== null && nowMs >= expiresAt
}

// The response names the limits every model shares, and older ones for Opus and
// Sonnet, as fields. A limit one model has to itself (Fable's weekly one) is
// only in `limits`: { kind: 'weekly_scoped', percent, resets_at, scope: { model:
// { display_name } } }. It can leave out its reset, which is then the shared
// weekly one.
function claudeWindows(j) {
  const windows = []
  for (const [name, w] of [['5h', j.five_hour], ['weekly', j.seven_day], ['weekly opus', j.seven_day_opus], ['weekly sonnet', j.seven_day_sonnet]]) {
    if (!w || !Number.isFinite(w.utilization) || w.utilization < 0) continue
    const resets = w.resets_at ? Date.parse(w.resets_at) : NaN
    windows.push({
      name, usedPercent: w.utilization, remainingPercent: Math.max(0, 100 - w.utilization),
      resetsAtMs: Number.isFinite(resets) && resets > 0 ? resets : null,
    })
  }
  for (const limit of Array.isArray(j.limits) ? j.limits : []) {
    if (limit?.kind !== 'weekly_scoped' || !Number.isFinite(limit.percent) || limit.percent < 0) continue
    const family = String(limit.scope?.model?.display_name || '').toLowerCase().replace(/^claude\s+/, '').match(/^[a-z]+/)?.[0]
    const name = `weekly ${family}`
    if (!family || windows.some(w => w.name === name)) continue
    const resets = limit.resets_at ? Date.parse(limit.resets_at) : NaN
    windows.push({
      name, usedPercent: limit.percent, remainingPercent: Math.max(0, 100 - limit.percent),
      resetsAtMs: Number.isFinite(resets) && resets > 0 ? resets : windows.find(w => w.name === 'weekly')?.resetsAtMs ?? null,
    })
  }
  return windows
}

const EXPIRED = Symbol('expired login')
// Private to the daemon. A reading round-tripped through an RPC cannot gate a mint.
const CLAUDE_LOGIN = Symbol('Claude login')
const NEXT_POLL = Symbol('Next Claude usage check')

function currentLogin(login, file, now) {
  return !!login?.tokenFileVersion
    && (login.expiresAt === null || now < login.expiresAt)
    && login.tokenFileVersion === tokenFileVersion(file)
}

export function claudeUsageMatchesTokenFile(reading, file, now) {
  const login = reading?.[CLAUDE_LOGIN]
  return currentLogin(login, file, now) && login.account === reading.account
}

// An undated window is usable only on the fresh check. A weekly window
// with room remaining cannot extend an exhausted five-hour window.
export function heldClaudeUsage(reading, file, now, fresh) {
  if (!claudeUsageMatchesTokenFile(reading, file, now)) return null
  if (fresh && !reading.stale) return reading
  const windows = reading.windows.filter(w => w.resetsAtMs > now)
  if (!windows.length || (reading.status === 'exhausted' && !sharedWindowUsedUp(windows))) return null
  return { ...reading, windows, stale: true }
}

function retryAt(header, now) {
  const value = String(header || '').trim()
  const at = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value)
  return Number.isFinite(at) && at > now ? Math.max(now + CLAUDE_POLL_MS, at) : now + CLAUDE_BACKOFF_MS
}

async function claudeSeat(ctx, base, token, login = null) {
  const unverified = { ...base, signedIn: null, extraUsageEnabled: null, windows: [] }
  if (token === EXPIRED || (token && jwtExpired(token, ctx.now))) return unknown(unverified, 'login expired', ctx.now)
  if (!token) return unknown(unverified, 'no Claude login found where a launch reads it', ctx.now)
  const prior = ctx.previous?.find(s => s.harness === 'claude' && s.account === base.account)
  const sameLogin = login && prior?.[CLAUDE_LOGIN]?.tokenFileVersion === login.tokenFileVersion
  // The Keychain has no file identity. Throttle its check too, but never
  // transfer an allowance across two unidentifiable logins.
  if (ctx.now < prior?.[NEXT_POLL]) {
    if (sameLogin || (!login && prior.status === 'unknown')) return prior
    if (!login) return { ...unknown(unverified, 'no current Claude usage reading', prior.observedAt), [NEXT_POLL]: prior[NEXT_POLL] }
  }
  if (login) unverified[CLAUDE_LOGIN] = login
  unverified[NEXT_POLL] = ctx.now + CLAUDE_POLL_MS
  const version = nonEmpty(ctx.env?.CLAUDE_CLI_VERSION) || '2.1.311'
  const userAgent = `claude-cli/${version} (external, cli)`
  const res = await fetchJson(ctx, CLAUDE_USAGE_URL, {
    Authorization: `Bearer ${token}`,
    'anthropic-beta': 'oauth-2025-04-20',
    'Content-Type': 'application/json',
    'User-Agent': userAgent,
  })
  if (!res.ok) {
    if (res.status === 429) unverified[NEXT_POLL] = retryAt(res.retryAfter, ctx.now)
    if (sameLogin && (res.status === 429 || res.status === 0 || res.status >= 500) && prior.status !== 'unknown') {
      return { ...prior, stale: true, [NEXT_POLL]: unverified[NEXT_POLL] }
    }
    return unknown(unverified, httpReason(res), ctx.now)
  }

  const windows = claudeWindows(res.json || {})
  const extra = res.json?.extra_usage?.is_enabled
  const extraUsageEnabled = typeof extra === 'boolean' ? extra : null
  if (!windows.length && extraUsageEnabled === null) return unknown(unverified, 'unrecognized usage response', ctx.now)
  const verified = { ...unverified, signedIn: true, extraUsageEnabled }
  return windows.length
    ? seat(verified, { windows, now: ctx.now })
    : unknown(verified, 'usage response contained no included windows', ctx.now)
}

// The login a Claude launch uses when it selects no account: Claude Code's own,
// in the keychain on macOS.
async function claudeDefaultToken(ctx) {
  const r = await ctx.run?.('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'])
  if (!r?.ok) return null
  try {
    const oauth = JSON.parse(String(r.stdout).trim())?.claudeAiOauth || {}
    if (!nonEmpty(oauth.accessToken)) return null
    return Number.isFinite(oauth.expiresAt) && ctx.now >= oauth.expiresAt ? EXPIRED : oauth.accessToken
  } catch { return null }
}

async function claudeAccountSeat(ctx, account) {
  const { name, token } = account
  const base = { harness: 'claude', account: name, label: `Claude ${name}`, source: 'api.anthropic.com oauth/usage' }
  const { token: held, identity } = readClaudeTokenFile(account, ctx.readFile)
  if (held && !identity) {
    return unknown({ ...base, signedIn: null, extraUsageEnabled: null, windows: [] }, 'Claude login could not be matched to the token file', ctx.now)
  }
  return claudeSeat(ctx, base, held, identity && { ...identity, file: token })
}

function codexWindow(w) {
  if (!w || !Number.isFinite(w.used_percent)) return null
  const secs = Number.isFinite(w.limit_window_seconds) ? w.limit_window_seconds : null
  const name = secs === 18_000 ? '5h' : secs === 604_800 ? 'weekly' : (secs ? `${secs}s` : 'window')
  return { name, usedPercent: w.used_percent, resetsAtMs: Number.isFinite(w.reset_at) && w.reset_at > 0 ? w.reset_at * 1000 : null }
}

async function codexSeat(ctx) {
  const authFile = path.join(codexHomeFor(ctx.config, ctx.env, ctx.home), 'auth.json')
  const base = { harness: 'codex', label: 'Codex', source: 'chatgpt.com wham/usage' }
  let tokens
  try { tokens = JSON.parse(ctx.readFile(authFile))?.tokens || {} } catch {
    return unknown(base, 'no Codex login found where a launch reads it', ctx.now)
  }
  const accessToken = nonEmpty(tokens.access_token)
  if (!accessToken) return unknown(base, 'no Codex login found where a launch reads it', ctx.now)
  if (jwtExpired(accessToken, ctx.now)) return unknown(base, 'login expired', ctx.now)
  const res = await fetchJson(ctx, CODEX_USAGE_URL, {
    Authorization: `Bearer ${accessToken}`, Accept: 'application/json',
    ...(nonEmpty(tokens.account_id) ? { 'ChatGPT-Account-Id': tokens.account_id } : {}),
  })
  if (!res.ok) return unknown(base, httpReason(res), ctx.now)
  const j = res.json || {}
  const windows = [codexWindow(j.rate_limit?.primary_window), codexWindow(j.rate_limit?.secondary_window)].filter(Boolean)
  if (!windows.length) return unknown(base, 'unrecognized usage response', ctx.now)
  return seat(base, { windows, limitReached: j.rate_limit?.limit_reached === true, plan: nonEmpty(j.plan_type), now: ctx.now })
}

function agyWindow(name, b) {
  if (!b) return null
  const frac = Number.isFinite(b.remainingFraction)
    ? b.remainingFraction
    : (Number.isFinite(b.remaining_fraction) ? b.remaining_fraction : NaN)
  if (!Number.isFinite(frac)) return null
  const resetStr = typeof b.resetTime === 'string' ? b.resetTime : (typeof b.reset_time === 'string' ? b.reset_time : '')
  const resets = resetStr ? Date.parse(resetStr) : NaN
  return { name, usedPercent: Math.round((1 - Math.max(0, Math.min(1, frac))) * 100), resetsAtMs: Number.isFinite(resets) && resets > 0 ? resets : null }
}

function agyBucketId(b) {
  return String(b?.bucketId || b?.id || '')
}

function agyGroupName(g) {
  return String(g?.displayName || g?.name || '')
}

function agyGroupWindows(group, prefix) {
  const buckets = Array.isArray(group?.buckets) ? group.buckets : []
  const match = (win) => buckets.find(b => agyBucketId(b) === `${prefix}-${win}` || b?.refreshWindowLabel === win || b?.window === win)
  return [
    agyWindow('5h', match('5h')),
    agyWindow('weekly', match('weekly')),
  ].filter(Boolean)
}

function agyGroupsOf(j) {
  if (Array.isArray(j?.command?.data?.groups)) return j.command.data.groups
  if (Array.isArray(j?.quotaSummary?.groups)) return j.quotaSummary.groups
  if (Array.isArray(j?.groups)) return j.groups
  return []
}

function agyWindows(j) {
  const groups = agyGroupsOf(j)
  const group = groups.find(g => /gemini/i.test(agyGroupName(g)))
    || groups.find(g => Array.isArray(g?.buckets) && g.buckets.some(b => /^gemini-/i.test(agyBucketId(b))))
    || groups[0]
  const windows = agyGroupWindows(group, 'gemini')
  if (windows.length) return windows
  const model = (Array.isArray(j?.buckets) ? j.buckets : []).find(b => /^gemini-/i.test(String(b?.model?.modelId || b?.modelId || '')) && (Number.isFinite(b?.remainingFraction) || Number.isFinite(b?.remaining_fraction)))
  const fallback = agyWindow('window', model)
  return fallback ? [fallback] : []
}

function agyThirdPartyWindows(j) {
  const groups = agyGroupsOf(j)
  const group = groups.find(g => Array.isArray(g?.buckets) && g.buckets.some(b => /^3p-/i.test(agyBucketId(b))))
    || groups.find(g => /claude|gpt|third/i.test(agyGroupName(g)))
  if (!group) return []
  return agyGroupWindows(group, '3p')
}

function agySeatsFromPayload(payload, source, now) {
  const base = { harness: 'agy', label: 'agy (Gemini)', source }
  const windows = agyWindows(payload)
  const geminiSeat = windows.length ? seat(base, { windows, now }) : unknown(base, 'unrecognized usage response', now)
  const thirdPartyWindows = agyThirdPartyWindows(payload)
  if (!thirdPartyWindows.length) return geminiSeat
  const thirdPartySeat = seat(
    { harness: 'agy', account: '3p', label: 'agy (Claude/GPT)', source },
    { windows: thirdPartyWindows, now },
  )
  return [geminiSeat, thirdPartySeat]
}

// When `agy usage` gives no reading, say whether a login exists at all. The
// Keychain is asked by service name and exit code only — no `-w`, so no secret
// is read and the metadata output is discarded.
async function agyKeyringLoginPresent(ctx) {
  if (process.platform !== 'darwin' || typeof ctx.run !== 'function') return false
  try {
    const r = await ctx.run('security', ['find-generic-password', '-s', AGY_KEYCHAIN_SERVICE])
    return r?.ok === true
  } catch { return false }
}

async function agyCliUsage(ctx) {
  if (typeof ctx.run !== 'function') return null
  const r = await ctx.run(ctx.agyPath || 'agy', ['usage', '--json'], { timeoutMs: ctx.agyTimeoutMs || AGY_USAGE_TIMEOUT_MS, env: ctx.env })
  if (!r?.ok) return null
  let parsed = null
  for (const line of String(r.stdout || '').trim().split('\n').reverse()) {
    try { parsed = JSON.parse(line.trim()); break } catch { /* skip non-JSON prefix lines */ }
  }
  if (!parsed || !agyGroupsOf(parsed).length) return null
  return agySeatsFromPayload(parsed, 'agy usage --json', ctx.now)
}

async function agySeat(ctx) {
  // Usage comes only from agy itself. agy's OAuth token is never read here or
  // sent to Google by this process: when `agy usage --json` gives no reading,
  // the seat is unknown.
  const cliResult = await agyCliUsage(ctx)
  if (cliResult) return cliResult
  const base = { harness: 'agy', label: 'agy (Gemini)', source: 'agy usage --json' }
  return unknown(base,
    await agyKeyringLoginPresent(ctx) ? AGY_KEYRING_REASON : 'no agy login found where a launch reads it', ctx.now)
}

async function museSeat(ctx) {
  const base = { harness: 'muse', label: 'Muse', source: 'muse usage --json' }
  const timeoutMs = ctx.museTimeoutMs || MUSE_USAGE_TIMEOUT_MS
  const r = await ctx.run(ctx.musePath || 'muse', ['usage', '--json'], { timeoutMs, env: { ...ctx.env, ...(ctx.museConfigHome ? { XDG_CONFIG_HOME: ctx.museConfigHome } : {}) } })
  // Measured on the Mini: with an API-key login (META_API_KEY) Muse launches,
  // but `muse usage --json` exits 1 with "not logged in: run `muse login`
  // first" on stderr and nothing on stdout, which JSON.parse read as
  // unparsable. Usage needs a `muse login` session.
  const said = `${r?.stderr || ''}\n${r?.stdout || ''}`
  if (/not logged in/i.test(said)) return unknown(base, 'muse usage needs a `muse login` session (an API-key login cannot read usage)', ctx.now)
  // Killed with nothing said (no exit status, no output): it ran out of time.
  if (!r?.ok && r?.status == null && !String(r?.stderr || '').trim()) return unknown(base, `muse usage --json did not finish within ${timeoutMs}ms`, ctx.now)
  if (!r?.ok) return unknown(base, 'muse usage --json failed', ctx.now)
  // The JSON object is the last line that parses; anything Muse prints
  // before it (a notice, an update hint) is not the reading.
  let parsed = null
  for (const line of String(r.stdout || '').trim().split('\n').reverse()) {
    try { parsed = JSON.parse(line.trim()); break } catch { /* not the JSON line */ }
  }
  if (!parsed) { try { parsed = JSON.parse(String(r.stdout).trim()) } catch { parsed = null } }
  // Not reproduced by hand (sequential or concurrent runs on the Mini all gave
  // JSON), so the reason carries what Muse printed: the next one says what it was.
  if (!parsed) {
    const excerpt = String(r.stdout || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    return unknown(base, `muse usage --json returned unparsable output (exit 0, ${String(r.stdout || '').length} characters: ${JSON.stringify(excerpt)})`, ctx.now)
  }
  const allowance = parsed?.allowance
  // Muse's server answers this intermittently ("the server sent no usage data
  // for this subscription"): measured on the Mini, it alternated with real
  // readings showing the weekly window 72% used. Not a reading of zero; the
  // seat cache answers it from the last good reading.
  if (!allowance && parsed?.reason === 'server_sent_no_usage') return unknown(base, MUSE_NO_USAGE_REASON, ctx.now)
  if (!allowance) return unknown(base, 'muse reported no allowance', ctx.now)
  const window = (name, w) => (w && Number.isFinite(w.usedPercent) ? { name, usedPercent: w.usedPercent, resetsAtMs: Number.isFinite(w.resetsAtMs) && w.resetsAtMs > 0 ? w.resetsAtMs : null } : null)
  return seat(base, { windows: [window('window', allowance.window), window('weekly', allowance.weekly)].filter(Boolean), plan: nonEmpty(allowance.tier), now: ctx.now })
}

/**
 * Usage for each seat a launch from `config` can use, for the harnesses whose
 * binary is installed (`installed`, by harness kind). Claude includes the login
 * in place and each declared account, or the launch default on daemons without
 * an account declaration.
 */
export async function collectSeatUsage({ config = {}, installed = {}, env = process.env, home = os.homedir(), museConfigHome = null, musePath = null, agyPath = null, previous = null, deps = {} } = {}) {
  const ctx = {
    config, env, home, museConfigHome, musePath, agyPath, previous,
    run: deps.run,
    fetchFn: deps.fetchFn || globalThis.fetch,
    readFile: deps.readFile || (file => fs.readFileSync(file, 'utf8')),
    now: deps.now ? deps.now() : Date.now(),
    timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT_MS,
  }
  const jobs = []
  if (installed.claude) {
    jobs.push(claudeDefaultToken(ctx).then(token => claudeSeat(ctx, { harness: 'claude', account: null, label: 'Claude (login in place)', source: 'api.anthropic.com oauth/usage' }, token)))
    // The daemon can fill this cache before it has a project cwd. Without an
    // account declaration, collect only the account the launch uses by default.
    const accounts = config.accounts?.claude === undefined
      ? [defaultClaudeAccount({ accounts: config.accounts, home })]
      : claudeAccountTokens(config, home, { includeWithoutLane: true }).accounts
    for (const account of accounts) jobs.push(claudeAccountSeat(ctx, account))
  }
  if (installed.codex) jobs.push(codexSeat(ctx))
  if (installed.agy) jobs.push(agySeat(ctx))
  if (installed.muse && typeof ctx.run === 'function') jobs.push(museSeat(ctx))
  const settled = await Promise.allSettled(jobs)
  const seats = []
  for (const result of settled) {
    if (result.status !== 'fulfilled') {
      seats.push({ status: 'unknown', reason: 'usage check failed', observedAt: ctx.now })
    } else if (Array.isArray(result.value)) {
      seats.push(...result.value)
    } else {
      seats.push(result.value)
    }
  }
  return seats
}

const seatKey = s => `${s.harness}:${s.account || ''}`

function sanitizePersistedSeat(s) {
  if (!s || typeof s !== 'object') return null
  if (s.harness === 'claude') return null
  if (s.status !== 'ok' && s.status !== 'exhausted') return null
  if (typeof s.harness !== 'string' || !s.harness || !Number.isFinite(s.observedAt)) return null
  const windows = Array.isArray(s.windows)
    ? s.windows
        .filter(w => w && typeof w.name === 'string' && Number.isFinite(w.usedPercent))
        .map(w => ({ name: w.name, usedPercent: w.usedPercent, resetsAtMs: Number.isFinite(w.resetsAtMs) && w.resetsAtMs > 0 ? w.resetsAtMs : null }))
    : []
  return {
    harness: s.harness,
    ...(s.account ? { account: String(s.account) } : { account: null }),
    ...(typeof s.label === 'string' ? { label: s.label } : {}),
    ...(typeof s.source === 'string' ? { source: s.source } : {}),
    status: s.status,
    windows,
    ...(typeof s.plan === 'string' ? { plan: s.plan } : {}),
    observedAt: s.observedAt,
  }
}

// Only the launch account, a fingerprint of the file metadata and times
// survive a restart. Never persist a pane, transcript, file path or login.
function observedClaudeSeat(login, observedAt, resetsAtMs, estimated) {
  return seat({
    harness: 'claude', account: login.account, label: `Claude ${login.account}`,
    source: 'observed session rate-limit', signedIn: null, extraUsageEnabled: null,
    [CLAUDE_LOGIN]: login, ...(estimated ? { estimated: true } : {}),
  }, {
    windows: [{ name: estimated ? 'session (estimated reset)' : 'session', usedPercent: 100, remainingPercent: 0, resetsAtMs }],
    now: observedAt,
  })
}

function loadPersistedLastGood(persistPath, observed, getClaudeAccounts, now) {
  const map = new Map()
  if (!persistPath) return map
  try {
    const raw = JSON.parse(fs.readFileSync(persistPath, 'utf8'))
    const entries = Array.isArray(raw?.seats) ? raw.seats : []
    for (const entry of entries) {
      const clean = sanitizePersistedSeat(entry)
      if (clean) map.set(seatKey(clean), clean)
    }
    if (Array.isArray(raw?.claudeLimits) && raw.claudeLimits.length) {
      const accounts = claudeAccounts({ accounts: getClaudeAccounts() }).values
      for (const limit of raw.claudeLimits) {
        if (!Number.isFinite(limit?.observedAt) || !Number.isFinite(limit.resetsAtMs)
          || limit.observedAt > now || limit.resetsAtMs <= now
          || !(limit.expiresAt === null || Number.isFinite(limit.expiresAt))) continue
        const file = accounts.find(a => a.name === limit.account)?.token
        const { account, tokenFileVersion, expiresAt } = limit
        const reading = observedClaudeSeat({ account, tokenFileVersion, expiresAt, file }, limit.observedAt, limit.resetsAtMs, limit.estimated === true)
        if (claudeUsageMatchesTokenFile(reading, file, now)) observed.set(account, reading)
      }
    }
  } catch { /* missing or corrupt cache starts clean */ }
  return map
}

function savePersistedLastGood(persistPath, lastGood, observed) {
  if (!persistPath) return
  try {
    const seats = [...lastGood.values()].map(sanitizePersistedSeat).filter(Boolean)
    const claudeLimits = [...observed.values()].map(s => {
      const { account, tokenFileVersion, expiresAt } = s[CLAUDE_LOGIN]
      return { account, tokenFileVersion, expiresAt, observedAt: s.observedAt, resetsAtMs: s.windows[0].resetsAtMs, estimated: s.estimated }
    })
    const dir = path.dirname(persistPath)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${persistPath}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, seats, claudeLimits }, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, persistPath)
  } catch { /* persistence failure is non-fatal */ }
}

/**
 * One collection shared by concurrent callers, a recent result reused for
 * `ttlMs`, and a seat whose live check was rate-limited or returned no data
 * answered from its last good reading within `staleOnRateLimitMs`, marked
 * with when that was. When `persistPath` is set, sanitized last-good readings
 * (never credentials) survive daemon restarts.
 */
//
// NEVER A WAIT ON THE PROBE unless the caller asks for one. A reading is
// answered at once from memory; a stale or missing one starts a refresh in the
// background. `waitMs` bounds how long a caller with no reading at all will
// wait for that refresh (the Mint UI and the CLI, briefly); 0 never waits (a
// mint). `peek()` reads what is held without starting anything.
export function createSeatUsageCache({ ttlMs = 60_000, staleOnRateLimitMs = 6 * 60 * 60_000, persistPath = null, now = Date.now, getClaudeAccounts = () => undefined } = {}) {
  let cached = null
  let inFlight = null
  const observed = new Map()
  const recovered = new Map()
  const lastGood = loadPersistedLastGood(persistPath, observed, getClaudeAccounts, now())
  const save = () => savePersistedLastGood(persistPath, lastGood, observed)

  // Keep session observations separate from the HTTP refresh. A slow
  // response cannot overwrite a later refusal or successful API turn.
  function observeClaude(login, { atMs, resetsAtMs, success, estimated }) {
    const time = now()
    if (!login?.account || !Number.isFinite(atMs) || atMs > time) return
    const { account, file, tokenFileVersion } = login
    if (!currentLogin(login, file, time)) return
    const previous = observed.get(account)
    const sameLogin = previous?.[CLAUDE_LOGIN].tokenFileVersion === tokenFileVersion
    const recovery = recovered.get(account)
    if (recovery?.tokenFileVersion === tokenFileVersion && recovery.atMs >= atMs) return
    if (sameLogin && previous.observedAt > atMs && !(previous.estimated && !estimated && !success)) return
    if (success) {
      recovered.set(account, { tokenFileVersion, atMs })
      if (sameLogin && observed.delete(account)) save()
    } else if (Number.isFinite(resetsAtMs) && resetsAtMs > time) {
      if (sameLogin && estimated && !previous.estimated && previous.windows[0].resetsAtMs > time) return
      observed.set(account, observedClaudeSeat(login, atMs, resetsAtMs, estimated))
      save()
    }
  }

  function heldValue() {
    const time = now()
    for (const [account, s] of observed) {
      if (s.windows[0].resetsAtMs <= time || !claudeUsageMatchesTokenFile(s, s[CLAUDE_LOGIN].file, time)) {
        observed.delete(account)
      }
    }
    if (!cached && !observed.size) return null
    const seats = (cached?.value || []).map(s => {
      if (s.harness !== 'claude') return s
      const login = s[CLAUDE_LOGIN]
      const limit = observed.get(s.account)
      // The provider may still hold a reading for the previous credential.
      // The mint checks the observation against its own selected file.
      if (limit) return limit
      const recovery = recovered.get(s.account)
      const cleared = recovery && recovery.tokenFileVersion === login?.tokenFileVersion
        && s.status === 'exhausted' && s.observedAt <= recovery.atMs
      const fresh = time - s.observedAt < ttlMs
      if (!login && (fresh || s.status === 'unknown')) return s
      const held = !cleared && heldClaudeUsage(s, login?.file, time, fresh || s.status === 'unknown')
      if (held) return held
      return unknown({ harness: s.harness, account: s.account, label: s.label, source: s.source,
        signedIn: null, extraUsageEnabled: null, windows: [] }, 'no current Claude usage reading', s.observedAt)
    })
    for (const limit of observed.values()) {
      if (!seats.some(s => s.harness === 'claude' && s.account === limit.account)) seats.push(limit)
    }
    return seats
  }
  function refresh(collect) {
    inFlight = (async () => {
      try {
        let updatedLastGood = false
        const seats = (await collect(cached?.value)).map(s => {
          if (s.harness === 'claude') return s
          if (s.status === 'ok' || s.status === 'exhausted') {
            const key = seatKey(s)
            const prev = lastGood.get(key)
            if (!prev || prev.observedAt !== s.observedAt) updatedLastGood = true
            lastGood.set(key, s)
            return s
          }
          // A provider that declined this one check (rate-limited, Muse's
          // server sending no data, or transient timeout) is answered from the
          // last good reading (seatUsageSummary drops windows past reset).
          const transient = /HTTP 429|timed out/.test(s.reason || '') || s.reason === MUSE_NO_USAGE_REASON
          const prev = transient && lastGood.get(seatKey(s))
          return prev && now() - prev.observedAt <= staleOnRateLimitMs ? { ...prev, stale: true } : s
        })
        if (updatedLastGood) save()
        cached = { at: now(), value: seats }
        return heldValue()
      } catch {
        // A failed refresh keeps the last reading; the next read tries again.
        return heldValue()
      } finally {
        inFlight = null
      }
    })()
    return inFlight
  }
  async function usage(collect, { waitMs = Infinity } = {}) {
    if (cached && now() - cached.at < ttlMs) return heldValue()
    const pending = inFlight || refresh(collect)
    if (cached || observed.size || waitMs <= 0) return heldValue()
    if (waitMs === Infinity) return pending
    let timer
    const giveUp = new Promise(resolve => { timer = setTimeout(() => resolve(null), waitMs); timer.unref?.() })
    try { return await Promise.race([pending, giveUp]) } finally { clearTimeout(timer) }
  }
  usage.peek = () => {
    const seats = heldValue()
    return seats && { seats, observedAt: cached?.at ?? Math.max(...seats.map(s => s.observedAt)), fresh: !!cached && now() - cached.at < ttlMs }
  }
  usage.observeClaude = observeClaude
  usage.refreshing = () => inFlight !== null
  return usage
}
