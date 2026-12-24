// The seat a mint lands on is the one its policy reads: the harness its model
// launches on, and for Claude the account the mint bills.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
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

test('unknown, unread, and bot mints are never refused', () => {
  assert.equal(mintSeatVerdictFrom(plan('agy', 'gemini'), held, { now: NOW }).verdict, null)
  assert.equal(mintSeatVerdictFrom(plan('codex', 'gpt-6'), null, { now: NOW }).verdict, null, 'no reading held yet')
  assert.equal(mintSeatOf({ explicitKind: 'bot', modelSpec: { harness: 'bot' } }), null)
})
