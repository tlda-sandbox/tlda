// The seat a mint lands on is the one its policy reads: the harness its model
// launches on, and for Claude the account the mint bills.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os, { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveClaudeCenterLaunch } from '../agent-launch/claude-center.mjs'
import { collectSeatUsage } from '../agent-launch/provider-usage.mjs'
import { mintSeatOf, mintSeatVerdictFrom } from './mint-seat-verdict.mjs'

const NOW = Date.parse('2026-11-29T12:00:00Z')
const win = usedPercent => [{ name: 'weekly', usedPercent, resetsAtMs: NOW + 86_400_000 }]
const held = [
  { harness: 'codex', account: null, status: 'exhausted', windows: win(100) },
  { harness: 'claude', account: null, status: 'ok', windows: win(20) },
  { harness: 'claude', account: 'team', status: 'exhausted', windows: win(100) },
  { harness: 'claude', account: 'max', status: 'ok', windows: win(95) },
  { harness: 'agy', account: null, status: 'unknown', reason: 'no agy login found where a launch reads it' },
]
const plan = (harness, alias, mintClaudeCenter) => ({ modelSpec: { harness, alias }, mintClaudeCenter })

test('a codex mint reads the codex seat: exhausted refuses, force mints with a warning', () => {
  assert.match(mintSeatVerdictFrom(plan('codex', 'gpt-6'), held, { now: NOW }).verdict.refuse, /^gpt-6's seat is exhausted/)
  assert.match(mintSeatVerdictFrom(plan('codex', 'gpt-6'), held, { force: true, now: NOW }).verdict.warn, /Minted anyway \(force\)/)
})

test('Claude preflight matches the launch account and current credential source', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mint-claude-usage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const values = Object.fromEntries(['max', 'team'].map(name => [name, {
    configRoot: join(root, name), token: join(root, `${name}-token`),
  }]))
  for (const [name, account] of Object.entries(values)) {
    mkdirSync(join(account.configRoot, 'app', 'claude'), { recursive: true })
    writeFileSync(account.token, `fake-${name}`)
  }
  const accounts = { claude: { default: 'max', values } }
  const seats = await collectSeatUsage({ config: { accounts }, installed: { claude: true }, env: {}, deps: {
    run: async () => ({ ok: true, stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'unrelated-keychain' } }) }),
    fetchFn: async (_url, { headers }) => ({
      ok: true, status: 200, text: async () => JSON.stringify({
        ...(headers.Authorization === 'Bearer fake-team' ? {
          five_hour: { utilization: 100, resets_at: new Date(NOW + 1000).toISOString() },
        } : {}),
        seven_day: { utilization: headers.Authorization === 'Bearer fake-team' ? 33 : headers.Authorization === 'Bearer fake-max' ? 95 : 20 },
        extra_usage: { is_enabled: headers.Authorization !== 'Bearer fake-max' },
      }),
    }),
    now: () => NOW,
  } })

  const opts = { now: NOW, fresh: true, env: {} }
  const noLane = { ...plan('claude', 'opus'), spawnConfig: { accounts } }
  const max = mintSeatVerdictFrom(noLane, seats, opts)
  assert.equal(max.seat.account, 'max')
  assert.match(max.verdict.warn, /seat is low \(weekly 5% left/)
  assert.deepEqual([max.usage.signedIn, max.usage.windows[0].remainingPercent, max.usage.extraUsageEnabled], [true, 5, false])

  const explicit = { ...plan('claude', 'opus', 'team'), spawnConfig: { accounts, agentConfigDir: join(values.max.configRoot, 'app') } }
  const team = mintSeatVerdictFrom(explicit, seats, opts)
  assert.equal(team.seat.account, 'team')
  assert.match(team.verdict.refuse, /^opus's \(claude account team\) seat is exhausted/)
  assert.equal(team.usage.extraUsageEnabled, true)

  const afterReset = mintSeatVerdictFrom(explicit, seats, { ...opts, now: NOW + 2000 })
  assert.equal(afterReset.verdict, null)
  assert.equal(afterReset.usage.status, 'unknown')
  assert.match(afterReset.usage.reason, /past its reset time/)
  assert.deepEqual(afterReset.usage.windows.map(({ name, remainingPercent }) => [name, remainingPercent]), [['weekly', 67]])
  assert.deepEqual([afterReset.usage.signedIn, afterReset.usage.extraUsageEnabled], [true, true])

  for (const unverified of [
    mintSeatVerdictFrom(explicit, seats, { ...opts, fresh: false }),
    mintSeatVerdictFrom(explicit, JSON.parse(JSON.stringify(seats)), opts),
    mintSeatVerdictFrom({ ...explicit, spawnConfig: { accounts } }, seats, opts),
    mintSeatVerdictFrom(noLane, seats, { ...opts, env: { ANTHROPIC_BASE_URL: 'https://example.test' } }),
  ]) {
    assert.deepEqual([unverified.verdict, unverified.usage.signedIn, unverified.usage.windows, unverified.usage.extraUsageEnabled],
      [null, null, [], null])
  }
  writeFileSync(values.team.token, 'a different fake team token')
  assert.equal(mintSeatVerdictFrom(explicit, seats, opts).usage.status, 'unknown')
})

test('a mint without an account declaration uses only the selected default Claude usage', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mint-claude-default-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  t.mock.method(os, 'homedir', () => home)
  const agentConfigDir = join(home, '.tlda', 'configs', 'staff-manager')
  const maxToken = join(home, '.claude', '.fleet-oauth-token')
  const teamToken = join(home, '.tlda', 'centers', 'team', 'oauth-token')
  mkdirSync(join(agentConfigDir, 'claude'), { recursive: true })
  mkdirSync(join(home, '.tlda', 'configs-team', 'staff-manager', 'claude'), { recursive: true })
  mkdirSync(join(home, '.claude'), { recursive: true })
  mkdirSync(join(home, '.tlda', 'centers', 'team'), { recursive: true })
  writeFileSync(maxToken, 'mock-default')
  writeFileSync(teamToken, 'mock-unselected')
  const launch = resolveClaudeCenterLaunch({ agentConfigDir, home })
  assert.deepEqual(launch, { center: 'max', agentConfigDir, oauthToken: 'mock-default' })

  const reads = []
  const requests = []
  // The daemon can fill its usage cache before it has a project cwd.
  const collect = () => collectSeatUsage({ home, env: {}, installed: { claude: true }, deps: {
    readFile: file => {
      reads.push(file)
      return readFileSync(file, 'utf8')
    },
    run: async () => ({ ok: true, stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'mock-keychain' } }) }),
    fetchFn: async (url, { method, headers }) => {
      requests.push([new URL(url).pathname, method, headers.Authorization])
      return { ok: true, status: 200, text: async () => JSON.stringify({
        seven_day: { utilization: headers.Authorization === 'Bearer mock-default' ? 95 : 100 },
        extra_usage: { is_enabled: false },
      }) }
    },
    now: () => NOW,
  } })
  const seats = await collect()
  const mint = { ...plan('claude', 'opus', launch.center), spawnConfig: { agentConfigDir } }
  assert.deepEqual(mintSeatOf(mint), { harness: 'claude', account: 'max' })
  assert.deepEqual(reads, [maxToken])
  assert.deepEqual(requests, [
    ['/api/oauth/usage', 'GET', 'Bearer mock-default'],
    ['/api/oauth/usage', 'GET', 'Bearer mock-keychain'],
  ])

  const opts = { now: NOW, fresh: true, env: {} }
  const matched = mintSeatVerdictFrom(mint, seats, opts)
  assert.match(matched.verdict.warn, /seat is low/)
  assert.deepEqual([matched.usage.signedIn, matched.usage.windows[0].remainingPercent, matched.usage.extraUsageEnabled], [true, 5, false])
  const noLane = { ...plan('claude', 'opus'), spawnConfig: {} }
  assert.deepEqual(mintSeatVerdictFrom(noLane, seats, opts), matched)

  const expectUnknown = verdict => assert.deepEqual(
    [verdict.verdict, verdict.usage.status, verdict.usage.signedIn, verdict.usage.windows, verdict.usage.extraUsageEnabled],
    [null, 'unknown', null, [], null],
  )
  expectUnknown(mintSeatVerdictFrom({ ...mint, mintClaudeCenter: 'team' }, seats, opts))
  expectUnknown(mintSeatVerdictFrom({ ...mint, spawnConfig: { agentConfigDir: join(home, 'unmatched') } }, seats, opts))
  writeFileSync(maxToken, 'mock-rotated-credential')
  expectUnknown(mintSeatVerdictFrom(mint, seats, opts))
  rmSync(maxToken)
  expectUnknown(mintSeatVerdictFrom(mint, seats, opts))
  expectUnknown(mintSeatVerdictFrom(mint, await collect(), opts))
  assert.deepEqual(reads, [maxToken, maxToken])
  assert.deepEqual(requests.slice(2), [['/api/oauth/usage', 'GET', 'Bearer mock-keychain']])

  writeFileSync(join(home, '.tlda', 'centers', 'current'), 'team')
  const switched = resolveClaudeCenterLaunch({ agentConfigDir, home })
  assert.equal(switched.center, 'team')
  const nextMint = { ...mint, mintClaudeCenter: switched.center }
  expectUnknown(mintSeatVerdictFrom(nextMint, seats, opts))
  const current = mintSeatVerdictFrom(nextMint, await collect(), opts)
  assert.equal(current.seat.account, 'team')
  assert.equal(current.usage.signedIn, true)
  assert.match(current.verdict.refuse, /seat is exhausted/)
  assert.deepEqual(reads.slice(2), [teamToken])
})

test('unknown, unread, and bot mints are never refused', () => {
  assert.equal(mintSeatVerdictFrom(plan('agy', 'gemini'), held, { now: NOW }).verdict, null)
  assert.equal(mintSeatVerdictFrom(plan('codex', 'gpt-6'), null, { now: NOW }).verdict, null, 'no reading held yet')
  assert.equal(mintSeatOf({ explicitKind: 'bot', modelSpec: { harness: 'bot' } }), null)
})
