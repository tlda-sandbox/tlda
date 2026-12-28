import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { claudeUsageMatchesTokenFile, collectSeatUsage, createSeatUsageCache } from './provider-usage.mjs'
import { readClaudeTokenFile } from './claude-token-file.mjs'

const NOW = Date.parse('2026-11-29T12:00:00Z')
const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => JSON.stringify(body),
})

function machine(t) {
  const root = mkdtempSync(join(tmpdir(), 'seat-usage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agentConfigDir = join(root, 'configs', 'app')
  mkdirSync(join(agentConfigDir, 'codex'), { recursive: true })
  writeFileSync(join(agentConfigDir, 'codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'codex-token', account_id: 'acct' } }))
  mkdirSync(join(root, 'tokens'), { recursive: true })
  writeFileSync(join(root, 'tokens', 'team'), 'setup-token-team\n')
  const config = { agentConfigDir, accounts: { claude: { default: 'max', values: {
    max: { configRoot: join(root, 'configs'), token: join(root, 'tokens', 'max') },
    team: { configRoot: join(root, 'configs-team'), token: join(root, 'tokens', 'team') },
  } } } }
  return { root, config }
}

test('each seat a launch can use reports what is left and when it resets, read with the launch\'s own login', async t => {
  const { root, config } = machine(t)
  const asked = []
  const fetchFn = async (url, { headers, method, body }) => {
    asked.push([url.split('?')[0], headers.Authorization, method, body])
    if (url.includes('wham/usage')) {
      return response(200, { plan_type: 'pro', rate_limit: {
        limit_reached: true,
        primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: NOW / 1000 + 3600 },
        secondary_window: { used_percent: 62, limit_window_seconds: 604_800, reset_at: NOW / 1000 + 86_400 },
      } })
    }
    if (headers.Authorization === 'Bearer setup-token-team') {
      return response(200, { five_hour: { utilization: 25, resets_at: '2026-11-29T14:00:00Z' },
        seven_day: { utilization: 62, resets_at: '2026-11-30T12:00:00Z' }, extra_usage: { is_enabled: false } })
    }
    if (headers.Authorization === 'Bearer default-login') {
      return response(200, { five_hour: { utilization: 40, resets_at: '2026-11-29T14:00:00Z' },
        seven_day: { utilization: 10, resets_at: '2026-12-02T00:00:00Z' }, extra_usage: { is_enabled: true } })
    }
    // A setup-token login lacks user:profile scope on /api/oauth/usage.
    return response(403, { error: 'scope' })
  }
  const run = async (command, args) => (command === 'security' && (args || []).includes('Claude Code-credentials')
    ? { ok: true, stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'default-login', expiresAt: NOW + 3_600_000 } }) }
    : { ok: false })
  const seats = await collectSeatUsage({ config, home: root, env: {}, installed: { claude: true, codex: true, agy: true }, deps: { fetchFn, run, now: () => NOW } })
  const by = Object.fromEntries(seats.map(s => [`${s.harness}${s.account ? `:${s.account}` : ''}`, s]))

  assert.equal(by.codex.status, 'exhausted')
  assert.deepEqual(by.codex.windows, [
    { name: '5h', usedPercent: 100, resetsAtMs: NOW + 3_600_000 },
    { name: 'weekly', usedPercent: 62, resetsAtMs: NOW + 86_400_000 },
  ])
  assert.equal(by.claude.status, 'ok')
  assert.deepEqual(by.claude.windows[0], { name: '5h', usedPercent: 40, remainingPercent: 60, resetsAtMs: Date.parse('2026-11-29T14:00:00Z') })
  assert.deepEqual([by.claude.signedIn, by.claude.extraUsageEnabled], [true, true])
  assert.equal(by['claude:team'].status, 'ok')
  assert.deepEqual(by['claude:team'].windows, [
    { name: '5h', usedPercent: 25, remainingPercent: 75, resetsAtMs: NOW + 7_200_000 },
    { name: 'weekly', usedPercent: 62, remainingPercent: 38, resetsAtMs: NOW + 86_400_000 },
  ])
  assert.deepEqual([by['claude:team'].signedIn, by['claude:team'].extraUsageEnabled], [true, false])
  assert.deepEqual([by['claude:max'].status, by['claude:max'].reason], ['unknown', 'no Claude login found where a launch reads it'])
  assert.deepEqual([by.agy.status, by.agy.reason], ['unknown', 'no agy login found where a launch reads it'])
  assert.ok(asked.some(([url, auth]) => url.endsWith('wham/usage') && auth === 'Bearer codex-token'))
  assert.ok(asked.some(([url, auth]) => url.endsWith('/api/oauth/usage') && auth === 'Bearer setup-token-team'))
  assert.ok(asked.every(([, , method, body]) => method === 'GET' && body === undefined))
  assert.equal(JSON.stringify(seats).includes('codex-token'), false, 'no credential leaves the module')
  assert.equal(JSON.stringify(seats).includes('setup-token-team'), false, 'no credential leaves the module')
})

test('a rejected Claude check cannot infer usage from headers or a prior undated window', async t => {
  const { root, config } = machine(t)
  const asked = []
  let clock = NOW
  let status = 200
  const fetchFn = async (url, { method }) => {
    asked.push([method, new URL(url).pathname])
    return response(status, { seven_day: { utilization: 25 }, extra_usage: { is_enabled: false } }, {
      'anthropic-ratelimit-unified-7d-utilization': '0.45',
    })
  }
  const collect = previous => collectSeatUsage({
    previous, config: { accounts: config.accounts }, home: root, env: {}, installed: { claude: true },
    deps: { fetchFn, run: async () => ({ ok: false }), now: () => clock },
  })
  const team = seats => seats.find(s => s.harness === 'claude' && s.account === 'team')
  const cache = createSeatUsageCache({ ttlMs: 60_000, now: () => clock })
  assert.equal(team(await cache(collect)).status, 'ok')
  for (const code of [403, 429]) {
    status = code
    clock += 300_000
    assert.equal(team(await cache(collect)).status, 'unknown', 'even the held reading is unknown while refreshing')
    await new Promise(resolve => setImmediate(resolve))
    const current = team(await cache(collect))
    assert.deepEqual([current.status, current.signedIn, current.windows, current.extraUsageEnabled], ['unknown', null, [], null])
    assert.match(current.reason, new RegExp(`HTTP ${code}`))
  }
  assert.deepEqual(asked, Array.from({ length: 3 }, () => ['GET', '/api/oauth/usage']))
})

test('Claude polls independently, honors Retry-After and reuses only active windows for the same token', async t => {
  const { config } = machine(t)
  const { team, max } = config.accounts.claude.values
  writeFileSync(max.token, 'other')
  let clock = NOW
  const now = () => clock
  const cache = createSeatUsageCache({ now })
  const calls = { team: 0, max: 0 }
  const fetchFn = async (_url, { headers }) => {
    const account = headers.Authorization === 'Bearer other' ? 'max' : 'team'
    calls[account]++
    if (calls[account] === 1) return response(200, {
      five_hour: { utilization: account === 'team' ? 100 : 50, resets_at: new Date(NOW + 20 * 60_000) },
      seven_day: { utilization: 12, resets_at: new Date(NOW + 86_400_000) },
    })
    return response(429, {}, { 'Retry-After': account === 'team' ? '1200' : new Date(NOW + 16 * 60_000).toUTCString() })
  }
  const read = async minute => {
    clock = NOW + minute * 60_000
    await cache(previous => collectSeatUsage({ previous, config, installed: { claude: true }, deps: { now, fetchFn } }))
    await new Promise(resolve => setImmediate(resolve))
    return Object.fromEntries(cache.peek().seats.map(s => [s.account, s]))
  }
  assert.equal((await read(0)).team.status, 'exhausted')
  const held = (await read(2)).team
  assert.equal(held.stale, true)
  assert.ok(claudeUsageMatchesTokenFile(held, team.token, clock))
  assert.equal(claudeUsageMatchesTokenFile(held, max.token, clock), false)
  assert.deepEqual(calls, { team: 1, max: 1 })
  assert.equal((await read(5)).team.status, 'exhausted')
  assert.equal((await read(15)).max.status, 'ok')
  assert.deepEqual(calls, { team: 2, max: 2 })
  await read(16)
  assert.deepEqual(calls, { team: 2, max: 3 })
  assert.equal((await read(20)).team.status, 'unknown', 'the exhausted window reset')
  assert.deepEqual((await read(24)).max.windows.map(w => w.name), ['weekly'])
  assert.equal(calls.team, 2)
  await read(25)
  assert.equal(calls.team, 3)
  writeFileSync(team.token, 'replacement')
  assert.equal((await read(26)).team.status, 'unknown')
  assert.equal(calls.team, 4, 'a new credential has its own backoff')
})

test('a 429 without Retry-After backs off, never creates exhaustion, and a turn clears even an in-flight OAuth refusal', async t => {
  const { config } = machine(t)
  const file = config.accounts.claude.values.team.token
  const { identity } = readClaudeTokenFile({ name: 'team', token: file })
  let clock = NOW, calls = 0, finish
  const now = () => clock
  const cache = createSeatUsageCache({ now })
  const fetchFn = async () => ++calls === 1 ? response(429, {}) : new Promise(resolve => { finish = resolve })
  const collect = previous => collectSeatUsage({ previous, config, installed: { claude: true }, deps: { now, fetchFn } })
  const current = () => cache.peek().seats.find(s => s.account === 'team')
  await cache(collect)
  clock += 9 * 60_000
  await cache(collect)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(current().status, 'unknown')
  assert.equal(calls, 1)
  clock += 60_000
  await cache(collect)
  assert.equal(calls, 2)
  cache.observeClaude({ ...identity, file }, { atMs: ++clock, success: true })
  finish(response(200, { five_hour: { utilization: 100, resets_at: new Date(clock + 60_000) } }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cache.refreshing(), false)
  assert.equal(current().status, 'unknown')
})

test('only sanitized session exhaustion survives restart, and a token change or JWT expiry invalidates it', async t => {
  const { config, root } = machine(t)
  const file = config.accounts.claude.values.team.token
  let clock = NOW
  const persistPath = join(root, 'seat-usage-cache.json')
  const restart = () => createSeatUsageCache({ now: () => clock, persistPath, getClaudeAccounts: () => config.accounts })
  const login = () => ({ ...readClaudeTokenFile({ name: 'team', token: file }).identity, file })
  const old = login()
  const limit = { atMs: clock, resetsAtMs: clock + 2 * 3_600_000 }
  restart().observeClaude(old, limit)
  const disk = readFileSync(persistPath, 'utf8')
  assert.ok(!disk.includes(file) && !disk.includes('setup-token-team'))
  assert.equal(JSON.parse(disk).claudeLimits[0].tokenFileVersion, old.tokenFileVersion)
  clock += 3_600_000
  const cache = restart()
  const [held] = cache.peek().seats
  assert.equal(held.source, 'observed session rate-limit')
  assert.equal(held.windows[0].resetsAtMs, limit.resetsAtMs)
  assert.ok(claudeUsageMatchesTokenFile(held, file, clock))
  assert.equal(JSON.stringify(held).includes(old.tokenFileVersion), false)
  const payload = Buffer.from(JSON.stringify({ exp: clock / 1000 + 30 })).toString('base64url')
  writeFileSync(file, `dummy.${payload}.test`)
  assert.equal(cache.peek(), null)
  assert.equal(restart().peek(), null)
  cache.observeClaude(old, limit)
  assert.equal(cache.peek(), null, 'another event from the old process cannot rebind to the new token')
  cache.observeClaude(login(), { ...limit, atMs: clock })
  assert.equal(restart().peek().seats[0].status, 'exhausted')
  clock += 30_000
  assert.equal(cache.peek(), null)
  assert.equal(restart().peek(), null)
})

test('expired Claude login skips the usage request and partial evidence stays separate', async t => {
  const { root } = machine(t)
  let requests = 0
  const collect = expiresAt => collectSeatUsage({ home: root, env: {}, installed: { claude: true }, deps: {
    run: async () => ({ ok: true, stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'mock-login', expiresAt } }) }),
    fetchFn: async () => { requests += 1; return response(200, { extra_usage: { is_enabled: false } }) },
    now: () => NOW,
  } }).then(seats => seats[0])
  const expired = await collect(NOW)
  assert.deepEqual([expired.status, expired.signedIn, expired.extraUsageEnabled, requests], ['unknown', null, null, 0])
  const partial = await collect(NOW + 60_000)
  assert.deepEqual([partial.status, partial.signedIn, partial.windows, partial.extraUsageEnabled, requests], ['unknown', true, [], false, 1])
})

test('agy usage never reads agy\'s token file or calls Google with it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'seat-usage-agy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'agy-secret', expiry: '2099-01-01T00:00:00Z' } }))
  let fetches = 0
  const seats = await collectSeatUsage({
    home: root, env: { ANTIGRAVITY_APP_DATA_DIR: root }, installed: { agy: true },
    deps: { fetchFn: async () => { fetches++; return response(200, {}) }, run: async () => ({ ok: false }), now: () => NOW },
  })
  assert.equal(fetches, 0)
  const gem = seats.find(s => s.harness === 'agy' && !s.account)
  assert.deepEqual([gem.status, gem.source], ['unknown', 'agy usage --json'])
  assert.equal(JSON.stringify(seats).includes('agy-secret'), false)
})

test('agy usage --json parses both Gemini and 3p (Claude/GPT) buckets without reading any token file', async () => {
  const run = async (command, args) => (command === 'agy' && args?.[0] === 'usage'
    ? {
        ok: true,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [
                    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.4864, reset_time: '2026-12-08T06:03:52Z' },
                    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9031, reset_time: '2026-12-04T02:23:10Z' },
                  ],
                },
                {
                  name: 'Claude and GPT models',
                  buckets: [
                    { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.8663, reset_time: '2026-12-06T15:17:04Z' },
                    { id: '3p-5h', window: '5h', remaining_fraction: 0.8115, reset_time: '2026-12-04T04:47:02Z' },
                  ],
                },
              ],
            },
          },
        }),
      }
    : { ok: false })
  const seats = await collectSeatUsage({ installed: { agy: true }, deps: { run, now: () => NOW } })
  const gem = seats.find(s => s.harness === 'agy' && !s.account)
  const thirdParty = seats.find(s => s.harness === 'agy' && s.account === '3p')
  assert.equal(gem.source, 'agy usage --json')
  assert.deepEqual(gem.windows.map(w => [w.name, w.usedPercent]), [['5h', 10], ['weekly', 51]])
  assert.deepEqual(thirdParty.windows.map(w => [w.name, w.usedPercent]), [['5h', 19], ['weekly', 13]])
})

test('agy usage --json treats epoch-0 reset_time on unused 100% buckets as null rather than expired', async () => {
  const run = async (command, args) => (command === 'agy' && args?.[0] === 'usage'
    ? {
        ok: true,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [
                    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.87, reset_time: '2026-12-08T06:03:52Z' },
                    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.61, reset_time: '2026-11-29T13:00:00Z' },
                  ],
                },
                {
                  name: 'Claude and GPT models',
                  buckets: [
                    { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
                    { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
                  ],
                },
              ],
            },
          },
        }),
      }
    : { ok: false })
  const seats = await collectSeatUsage({ installed: { agy: true }, deps: { run, now: () => NOW } })
  const thirdParty = seats.find(s => s.harness === 'agy' && s.account === '3p')
  assert.deepEqual(thirdParty.windows, [
    { name: '5h', usedPercent: 0, resetsAtMs: null },
    { name: 'weekly', usedPercent: 0, resetsAtMs: null },
  ])
})

test('persisted last-good cache survives a restart when Muse returns server_sent_no_usage', async t => {
  const root = mkdtempSync(join(tmpdir(), 'seat-usage-persist-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const persistPath = join(root, 'seat-usage-cache.json')
  const good = [{ harness: 'muse', account: null, label: 'Muse', status: 'ok', windows: [{ name: 'weekly', usedPercent: 42, resetsAtMs: NOW + 86_400_000 }], observedAt: NOW }]
  const cache1 = createSeatUsageCache({ ttlMs: 60_000, persistPath, now: () => NOW })
  await cache1(async () => good)

  // Simulate daemon restart 10 minutes later where Muse sends no usage data.
  const later = NOW + 10 * 60_000
  const cache2 = createSeatUsageCache({ ttlMs: 60_000, persistPath, now: () => later })
  const res = await cache2(async () => [{ harness: 'muse', account: null, status: 'unknown', reason: "Muse's server sent no usage data this time", observedAt: later }])
  assert.deepEqual([res[0].status, res[0].stale, res[0].windows[0].usedPercent, res[0].observedAt], ['ok', true, 42, NOW])
})

test('agy: no token file but a Keychain login says so, without reading any secret', async t => {
  const { root, config } = machine(t)
  const commands = []
  const run = async (command, args) => {
    commands.push([command, ...(args || [])])
    return command === 'security' && (args || []).includes('gemini')
      ? { ok: true, stdout: 'keychain: "/Users/test/Library/Keychains/login.keychain-db"\nclass: "genp"\n', stderr: '' }
      : { ok: false }
  }
  let fetched = false
  const [seat] = await collectSeatUsage({
    config, home: root, env: {}, installed: { agy: true },
    deps: { run, fetchFn: async () => { fetched = true; throw new Error('must not fetch without a token') }, now: () => NOW },
  })
  assert.equal(seat.harness, 'agy')
  assert.equal(seat.status, 'unknown')
  if (process.platform === 'darwin') {
    assert.equal(seat.reason, 'logged in via Keychain; usage unknown')
    assert.deepEqual(commands, [['agy', 'usage', '--json'], ['security', 'find-generic-password', '-s', 'gemini']])
    assert.ok(!commands.flat().includes('-w'), 'presence only: the secret is never asked for')
  } else {
    assert.equal(seat.reason, 'no agy login found where a launch reads it')
  }
  assert.equal(fetched, false)
  // No Keychain item: the old reason stands rather than inventing a login.
  const [out] = await collectSeatUsage({
    config, home: root, env: {}, installed: { agy: true },
    deps: { run: async () => ({ ok: false, stdout: '', stderr: 'The specified item could not be found in the keychain.' }), now: () => NOW },
  })
  assert.deepEqual([out.status, out.reason], ['unknown', 'no agy login found where a launch reads it'])
})

test('a provider failure reads as unknown, never as a number', async t => {
  const { root, config } = machine(t)
  const seats = await collectSeatUsage({ config, home: root, env: {}, installed: { codex: true }, deps: { fetchFn: async () => { throw new Error('offline') }, now: () => NOW } })
  assert.deepEqual(seats.map(s => [s.harness, s.status, s.reason]), [['codex', 'unknown', 'provider unreachable (network error)']])
})

test('the cache reuses a recent reading, and answers a rate-limited check from the last good one', async () => {
  let clock = NOW
  const cache = createSeatUsageCache({ ttlMs: 60_000, staleOnRateLimitMs: 30 * 60_000, now: () => clock })
  let calls = 0
  const good = [{ harness: 'codex', account: null, status: 'ok', windows: [{ name: '5h', usedPercent: 30, resetsAtMs: null }], observedAt: NOW }]
  const limited = [{ harness: 'codex', account: null, status: 'unknown', reason: 'provider rate-limited this check (HTTP 429)', observedAt: NOW + 120_000 }]
  assert.deepEqual(await cache(async () => { calls++; return good }), good)
  assert.deepEqual(await cache(async () => { calls++; return limited }), good, 'within the TTL nothing is asked again')
  assert.equal(calls, 1)
  clock += 120_000
  // Stale: the held reading is answered at once, and a refresh starts behind it.
  assert.deepEqual(await cache(async () => { calls++; return limited }), good)
  await new Promise(resolve => setImmediate(resolve))
  const answered = await cache(async () => { calls++; return limited })
  assert.deepEqual([answered[0].status, answered[0].stale, answered[0].windows[0].usedPercent], ['ok', true, 30], 'the rate-limited refresh kept the last good reading')
  assert.equal(calls, 2)
})

test('a read never waits on a slow provider unless it asks to, and then only as long as it asked', async () => {
  const cache = createSeatUsageCache({ ttlMs: 60_000 })
  let finish
  const slow = () => new Promise(resolve => { finish = () => resolve([{ harness: 'codex', status: 'ok', windows: [] }]) })
  let t = Date.now()
  assert.equal(await cache(slow, { waitMs: 0 }), null, 'nothing held yet: no reading, and no wait')
  assert.ok(Date.now() - t < 50)
  t = Date.now()
  assert.equal(await cache(slow, { waitMs: 100 }), null, 'a bounded wait gives up at its bound')
  assert.ok(Date.now() - t >= 90 && Date.now() - t < 500, `${Date.now() - t}ms`)
  finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await cache(slow, { waitMs: 0 }))[0].status, 'ok', 'the background refresh is what the next read gets')
})

test('Muse: an API-key login that cannot read usage says so, and the JSON line is found after a notice', async () => {
  const notLoggedIn = async () => ({ ok: false, stdout: '', stderr: 'muse usage: not logged in: run `muse login` first\n' })
  const [seat] = await collectSeatUsage({ installed: { muse: true }, env: {}, deps: { run: notLoggedIn, now: () => NOW } })
  assert.deepEqual([seat.harness, seat.status, seat.reason], ['muse', 'unknown', 'muse usage needs a `muse login` session (an API-key login cannot read usage)'])
  const withNotice = async () => ({ ok: true, stdout: 'A newer muse is available.\n' + JSON.stringify({ allowance: { tier: 'pro', window: { usedPercent: 40, resetsAtMs: NOW + 3600_000 } } }) + '\n' })
  const [read] = await collectSeatUsage({ installed: { muse: true }, env: {}, deps: { run: withNotice, now: () => NOW } })
  assert.deepEqual([read.status, read.windows[0].usedPercent], ['ok', 40])
})

// Real `muse usage --json` output captured on the Mini, 2026-11-29: the same
// subscription alternated between these two within a minute.
const MUSE_READING = '{"schemaVersion":1,"allowance":{"tier":"Muse Code Power Usage","window":{"usedPercent":0,"resetsAtMs":1795998342000},"weekly":{"usedPercent":72,"resetsAtMs":1795996800000},"asOfMs":1795980356824,"source":"server"},"reason":null,"hint":null}\n'
const MUSE_NO_DATA = '{"schemaVersion":1,"allowance":null,"reason":"server_sent_no_usage","hint":"the server sent no usage data for this subscription; this can happen before your first use in a new window"}\n'

test('Muse: a no-data answer is not a reading of zero; the cache answers it from the last good one', async () => {
  const muse = stdout => collectSeatUsage({ installed: { muse: true }, env: {}, deps: { run: async () => ({ ok: true, stdout, stderr: '' }), now: () => NOW } }).then(seats => seats[0])
  const good = await muse(MUSE_READING)
  assert.deepEqual([good.status, good.windows.map(w => w.usedPercent)], ['ok', [0, 72]])
  const none = await muse(MUSE_NO_DATA)
  assert.deepEqual([none.status, none.reason], ['unknown', "Muse's server sent no usage data this time"])
  let clock = NOW
  const cache = createSeatUsageCache({ ttlMs: 60_000, now: () => clock })
  await cache(async () => [good])
  clock += 120_000
  await cache(async () => [none])
  await new Promise(resolve => setImmediate(resolve))
  const answered = await cache(async () => [none], { waitMs: 0 })
  assert.deepEqual([answered[0].status, answered[0].stale, answered[0].windows[1].usedPercent], ['ok', true, 72])
})

test('Muse: output that will not parse says what it was', async () => {
  const [seat] = await collectSeatUsage({ installed: { muse: true }, env: {}, deps: { run: async () => ({ ok: true, stdout: 'Updating muse…\n{"schemaVersion":', stderr: '' }), now: () => NOW } })
  assert.equal(seat.status, 'unknown')
  assert.match(seat.reason, /^muse usage --json returned unparsable output \(exit 0, 32 characters: "Updating muse… \{\\"schemaVersion\\":"\)$/)
})
