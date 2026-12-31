// The seat a mint lands on is the one its policy reads: the harness its model
// launches on, and for Claude the account the mint bills.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os, { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveClaudeCenterLaunch } from '../agent-launch/claude-center.mjs'
import { collectSeatUsage, createSeatUsageCache } from '../agent-launch/provider-usage.mjs'
import { createClaudeStatusState, extractClaudeStatusFacts } from '../agent-runtime/claude-status.mjs'
import { createAgentStatus } from './agent-status.mjs'
import { claudeSessionLogin, mintSeatOf, mintSeatVerdictFrom } from './mint-seat-verdict.mjs'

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
        limits: headers.Authorization === 'Bearer fake-max'
          ? [{ kind: 'weekly_scoped', percent: 100, scope: { model: { display_name: 'Fable' } } }] : [],
        extra_usage: { is_enabled: headers.Authorization !== 'Bearer fake-max' },
      }),
    }),
    now: () => NOW,
  } })

  const opts = { now: NOW, fresh: true, env: {} }
  const { agentAccountChoices } = await import('./wake-center.mjs')
  const accountList = (now, model = { modelSpec: { id: 'claude-opus' } }) => agentAccountChoices({
    facts: { sessionId: 'session', sessionPath: '/example/session.jsonl', processState: { harness: 'claude' },
      launchRecipe: { kind: 'claude', claudeCenter: 'max', ...model } },
    accounts: { claude: { ...accounts.claude, people: { 'fleet:reader': 'team' } } },
    held: { seats, fresh: true }, now,
  }).accounts
  assert.deepEqual(accountList(NOW).map(row => [row.name, row.limited, row.ownerIds]), [
    ['max', false, undefined], ['team', true, ['fleet:reader']],
  ])
  assert.equal(accountList(NOW, { modelSpec: { alias: 'fable' } })[0].limited, true)
  assert.equal(accountList(NOW, { model: 'opus' })[0].limited, false)
  assert.equal(accountList(NOW, { model: 'fable' })[0].limited, true)
  assert.equal(accountList(NOW + 2000)[1].limited, null, 'past a reset is unknown')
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

  const heldReading = mintSeatVerdictFrom(explicit, seats, { ...opts, fresh: false })
  assert.match(heldReading.verdict.refuse, /seat is exhausted.*resets in/)
  assert.deepEqual(heldReading.usage.windows.map(w => w.name), ['5h'], 'only dated windows can be held')
  assert.equal(mintSeatVerdictFrom(explicit, seats, { ...opts, fresh: false, now: NOW + 1000 }).verdict, null)
  for (const unverified of [
    mintSeatVerdictFrom(noLane, seats, { ...opts, fresh: false }),
    mintSeatVerdictFrom(explicit, JSON.parse(JSON.stringify(seats)), opts),
    mintSeatVerdictFrom({ ...explicit, spawnConfig: { accounts } }, seats, opts),
    mintSeatVerdictFrom(noLane, seats, { ...opts, env: { ANTHROPIC_BASE_URL: 'https://example.test' } }),
  ]) {
    assert.deepEqual([unverified.verdict, unverified.usage.signedIn, unverified.usage.windows, unverified.usage.extraUsageEnabled],
      [null, null, [], null])
  }
  writeFileSync(values.team.token, 'a different fake team token')
  assert.equal(mintSeatVerdictFrom(explicit, seats, opts).usage.status, 'unknown')
  assert.equal(mintSeatVerdictFrom(explicit, seats, { ...opts, fresh: false }).verdict, null)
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

function session(t) {
  const root = mkdtempSync(join(tmpdir(), 'claude-session-usage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const values = Object.fromEntries(['max', 'team', 'other'].map(name => {
    const configRoot = join(root, name)
    mkdirSync(join(configRoot, 'lane', 'claude'), { recursive: true })
    const token = join(configRoot, 'token')
    writeFileSync(token, `fake-${name}`)
    return [name, { configRoot, token }]
  }))
  const accounts = { claude: { default: 'max', values } }
  const spawnConfig = { accounts, agentConfigDir: join(values.max.configRoot, 'lane') }
  let clock = new Date(2026, 10, 16, 9).getTime()
  const now = () => clock
  const restart = () => createSeatUsageCache({ now, persistPath: join(root, 'cache.json'), getClaudeAccounts: () => accounts })
  const cache = restart()
  const agent = { id: 'fleet:one', session_id: 'one', tmux_session: 'session' }
  const facts = { sessionId: agent.session_id, launchRecipe: { config: spawnConfig, claudeCenter: 'team' },
    processState: { harness: 'claude', tmux_session: agent.tmux_session } }
  const select = center => resolveClaudeCenterLaunch({ ...spawnConfig, center, resume: true,
    onToken: identity => { facts.processState.claude_seat = { ...identity, startedAt: clock } } })
  select('team')
  const observe = (id, evidence) => {
    assert.equal(id, agent.id)
    cache.observeClaude(claudeSessionLogin(facts, evidence, accounts, {}), evidence)
  }
  let pane
  const status = createAgentStatus({
    getAgents: () => [agent], getAdmit: () => () => ({}), harnessForAgent: () => ({ kind: 'claude' }),
    isConnected: () => true, statusScanMs: 1000, now, capturePanes: async () => new Map([[agent.tmux_session, pane]]),
    onClaudeUsage: observe,
  })
  const scan = async text => { pane = text; status.armAgent(agent.id); await status.scanStatus() }
  const mint = (account = 'team', force = false, store = cache) => {
    const request = account === 'codex' ? plan('codex', 'gpt') : { ...plan('claude', 'opus', account), spawnConfig }
    const held = store.peek()
    return mintSeatVerdictFrom(request, held?.seats, { now: clock, force, fresh: held?.fresh, env: {} })
  }
  const transcript = createClaudeStatusState()
  const record = row => {
    const ts = new Date(++clock).toISOString()
    const result = extractClaudeStatusFacts({ ...row, timestamp: ts, sessionId: agent.session_id }, transcript, agent.session_id)
    if (result?.claudeUsage) observe(agent.id, { ...result.claudeUsage, sessionId: agent.session_id })
  }
  return { cache, now, scan, mint, restart, values, facts, accounts, record, select, advance: ms => { clock += ms } }
}

const waiting = readFileSync(new URL('../agent-runtime/fixtures/claude-usage-limit-waiting.pane', import.meta.url), 'utf8')
const menu = readFileSync(new URL('./fixtures/claude-rate-limit-menu.pane.txt', import.meta.url), 'utf8')

for (const [label, pane] of [['footer', waiting], ['menu', menu]]) {
  test(`Claude ${label} refuses the next mint only on its own account, including before the first provider check`, async t => {
    const h = session(t)
    await h.scan(`${pane}\n❯\n? for shortcuts`)
    assert.equal(h.mint().verdict, null, 'old scrollback')
    await h.scan(pane)
    assert.match(h.mint().verdict.refuse, /claude account team.*exhausted.*resets in 2h 0m/)
    assert.match(h.mint('team', true).verdict.warn, /Minted anyway/)
    for (const target of ['max', 'other', 'codex']) assert.equal(h.mint(target).verdict, null)
    await h.cache(async () => [{ harness: 'claude', account: 'team', status: 'unknown', reason: 'HTTP 429' }])
    h.advance(3_600_000)
    assert.match(h.mint().verdict.refuse, /resets in 1h 0m/)
    assert.match(h.mint('team', false, h.restart()).verdict.refuse, /resets in 1h 0m/)
    h.advance(3_600_000)
    await h.scan(pane)
    assert.equal(h.mint().verdict, null)
    assert.equal(h.mint('team', false, h.restart()).verdict, null)
  })
}

test('an old session cannot lock or release a replacement token, even after its banner changes', async t => {
  const h = session(t)
  await h.cache(previous => collectSeatUsage({ config: { accounts: h.accounts }, previous, installed: { claude: true },
    deps: { now: h.now, fetchFn: async () => ({ status: 429, ok: false, text: async () => '{}' }) } }))
  await h.scan(waiting)
  assert.ok(h.mint().verdict.refuse)
  const old = h.facts.processState.claude_seat
  writeFileSync(h.values.team.token, 'new-login')
  assert.equal(h.mint().verdict, null)
  await h.scan(waiting.replaceAll('11am', '12pm'))
  assert.equal(h.mint().verdict, null)
  h.select('team')
  h.record({ type: 'rate_limit', resetsAt: h.now() + 300_000 })
  assert.ok(h.mint().verdict.refuse)
  h.facts.processState.claude_seat = old
  h.record({ type: 'user', uuid: 'a' })
  h.record({ type: 'assistant', uuid: 'b', parentUuid: 'a', message: { stop_reason: 'end_turn' } })
  h.record({ type: 'system', subtype: 'turn_duration', uuid: 'c', parentUuid: 'b' })
  assert.ok(h.mint().verdict.refuse)
})

test('a new token path supersedes the previous provider check without crossing credential sources', async t => {
  const h = session(t)
  await h.cache(previous => collectSeatUsage({ config: { accounts: h.accounts }, previous, installed: { claude: true },
    deps: { now: h.now, fetchFn: async () => ({ status: 429, ok: false, text: async () => '{}' }) } }))
  const original = h.values.team.token
  h.values.team.token = join(h.values.team.configRoot, 'replacement')
  writeFileSync(h.values.team.token, 'new-login')
  h.select('team')
  await h.scan(waiting)
  assert.ok(h.mint().verdict.refuse)
  h.values.team.token = original
  assert.equal(h.mint().verdict, null)
})

test('a missing reset gets one bounded cooldown and never replaces an explicit reset', async t => {
  const h = session(t)
  const warning = '⚠ Usage limit reached'
  await h.scan(warning)
  assert.match(h.mint().verdict.refuse, /estimated reset.*resets in 10m/)
  h.advance(600_000)
  await h.scan(warning)
  assert.equal(h.mint().verdict, null)
  await h.scan(waiting)
  await h.scan(warning)
  assert.match(h.mint().verdict.refuse, /resets in 1h 50m/)
})

test('JSONL refusal and pane survive error turns, then a successful turn releases only that login', async t => {
  const h = session(t)
  const turn = error => {
    h.record({ type: 'user', uuid: 'input' })
    h.record({ type: 'assistant', uuid: 'reply', parentUuid: 'input', isApiErrorMessage: !!error, error,
      message: { stop_reason: 'end_turn', content: error ? 'Limit reached · resets 11am' : 'done' } })
    h.record({ type: 'system', subtype: 'turn_duration', uuid: 'duration', parentUuid: 'reply' })
  }
  turn('rate_limit')
  assert.match(h.mint().verdict.refuse, /resets in 2h 0m/)
  await h.scan(waiting)
  turn('server_error')
  h.select('max')
  turn()
  assert.ok(h.mint().verdict.refuse)
  h.select('team')
  turn()
  await h.scan(waiting)
  assert.equal(h.mint().verdict, null)
  assert.equal(h.mint('team', false, h.restart()).verdict, null)
})

test('a pre-upgrade process needs its recorded account, unchanged file and matching binding', t => {
  const { facts, accounts } = session(t)
  delete facts.processState.claude_seat
  const atMs = Date.now() + 1000
  const evidence = { sessionId: 'one', tmuxSession: 'session', atMs }
  facts.createdAt = new Date(atMs).toISOString()
  const read = (extra, env = {}) => claudeSessionLogin(facts, { ...evidence, ...extra }, accounts, env)
  assert.equal(read().account, 'team')
  assert.equal(read({ sessionId: 'unbound' }), null)
  assert.equal(read({ tmuxSession: 'unbound' }), null)
  assert.equal(read({}, { ANTHROPIC_BASE_URL: 'https://example.invalid' }), null)
  facts.processState.model = 'muse-test'
  assert.equal(read(), null)
  delete facts.processState.model
  facts.createdAt = new Date(0).toISOString()
  assert.equal(read(), null)
  facts.createdAt = new Date(atMs).toISOString()
  delete facts.launchRecipe.claudeCenter
  assert.equal(read(), null, 'the configured default is not the process account')
})
