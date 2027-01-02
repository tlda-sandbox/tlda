// The availability probe reports the login a launch would use. It checked
// Codex at ~/.codex and Claude in the keychain only, while a launch from a lane
// runs Codex with CODEX_HOME=<lane>/codex and bills a selected Claude account
// through that account's declared token file. They agreed on one machine only
// because both lanes' Codex auth.json were symlinks to ~/.codex/auth.json.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'availability-logins-home-'))
process.env.HOME = home
const { probeSpawnAvailability } = await import('./availability.mjs')
const { withDaemonModelAliases } = await import('./permission-ledger.mjs')
const { collectSeatUsage } = await import('./provider-usage.mjs')
test.after(() => rmSync(home, { recursive: true, force: true }))

const binaries = { claude: '/bin/claude', codex: '/bin/codex', goose: null, muse: null, agy: null }
const run = async (command, args = []) => {
  if (command === 'zsh' && /command -v/.test(args[1] || '')) {
    return { ok: true, stdout: Object.entries(binaries).map(([name, found]) => `tlda-path ${name} ${found || ''}\n`).join('') }
  }
  if (command === 'security') return { ok: true, stdout: '{}' }
  return { ok: false, stdout: '', stderr: '' }
}

function lane() {
  const root = mkdtempSync(join(tmpdir(), 'availability-logins-'))
  const max = join(root, 'configs')
  const team = join(root, 'configs-team')
  const agentConfigDir = join(max, 'app')
  mkdirSync(join(agentConfigDir, 'codex'), { recursive: true })
  writeFileSync(join(agentConfigDir, 'codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'x' } }))
  mkdirSync(join(root, 'tokens'), { recursive: true })
  writeFileSync(join(root, 'tokens', 'max'), 'sk-ant-oat-max\n')
  const accounts = { claude: { default: 'max', values: {
    max: { configRoot: max, token: join(root, 'tokens', 'max') },
    team: { configRoot: team, token: join(root, 'tokens', 'team') },
  } } }
  return { root, config: { agentConfigDir, accounts, permissionProfiles: {} } }
}

test('Codex is checked in the lane\'s CODEX_HOME, which is where a launch reads its login', async t => {
  const { root, config } = lane()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // The home directory holds no Codex login; the lane does.
  const result = await probeSpawnAvailability({ env: {}, deps: { config, run } })
  assert.equal(result.harnesses.codex.authenticated.ok, true, JSON.stringify(result.harnesses.codex.authenticated))
  assert.equal(result.harnesses.codex.authenticated.authFile, join(config.agentConfigDir, 'codex', 'auth.json'))
  assert.equal(result.harnesses.codex.available, true)
})

test('each declared Claude account is listed with whether a launch can bill it', async t => {
  const { root, config } = lane()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const result = await probeSpawnAvailability({ env: {}, deps: { config, run } })
  const accounts = result.harnesses.claude.accounts
  assert.deepEqual(accounts?.map(account => [account.name, account.ok]), [['max', true], ['team', false]], JSON.stringify(accounts))
  assert.match(accounts[1].detail, /no OAuth token readable at .*tokens\/team/)
})

test('with no lane, Codex is read where the launch leaves it and no Claude account applies', async () => {
  const result = await probeSpawnAvailability({ env: {}, deps: { config: { permissionProfiles: {} }, run } })
  assert.equal(result.harnesses.codex.authenticated.ok, false)
  assert.match(result.harnesses.codex.authenticated.detail || '', new RegExp(`${home}/\\.codex/auth\\.json`))
  assert.deepEqual(result.harnesses.claude.accounts, [])
})

test('asked for usage, each harness and each declared Claude account carries its own seat; unasked, none is fetched', async t => {
  const { root, config } = lane()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const seats = [
    { harness: 'claude', account: null, status: 'ok', windows: [] },
    { harness: 'claude', account: 'team', status: 'exhausted', windows: [{ name: '5h', usedPercent: 100, resetsAtMs: 1 }] },
    { harness: 'codex', account: null, status: 'unknown', reason: 'login expired' },
  ]
  let collected = 0
  const deps = { config, run, collectSeatUsage: async () => { collected++; return seats }, usageCache: collect => collect() }
  const plain = await probeSpawnAvailability({ env: {}, deps })
  assert.equal(collected, 0)
  assert.equal(plain.harnesses.codex.usage, undefined)
  const withUsage = await probeSpawnAvailability({ env: {}, usage: true, deps })
  assert.equal(withUsage.harnesses.codex.usage.reason, 'login expired')
  assert.equal(withUsage.harnesses.claude.usage, undefined, 'the default account has no reading of its own')
  assert.deepEqual(withUsage.harnesses.claude.accounts.map(a => [a.name, a.usage?.status ?? null]), [['max', null], ['team', 'exhausted']])
})

// The mint panel's seat choice says which account a launch selecting none bills
// to.
test('the declared default Claude account is named beside the accounts', async t => {
  const { root, config } = lane()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const result = await probeSpawnAvailability({ env: {}, deps: { config, run } })
  assert.equal(result.harnesses.claude.defaultAccount, 'max')
})

test('each Claude model names the account a mint of it would use, with that account\'s usage for it', async t => {
  const { root, config } = lane()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { max, team } = config.accounts.claude.values
  mkdirSync(join(team.configRoot, 'app', 'claude'), { recursive: true })
  writeFileSync(max.token, 'token-max')
  writeFileSync(team.token, 'token-team')
  const at = hours => new Date(Date.now() + hours * 3_600_000).toISOString()
  const fetchFn = async (_url, { headers }) => {
    const isTeam = headers.Authorization.endsWith('-team')
    return { ok: true, status: 200, text: async () => JSON.stringify({
      seven_day: { utilization: 30, resets_at: at(isTeam ? 20 : 90) },
      limits: [{ kind: 'weekly_scoped', percent: isTeam ? 100 : 5, resets_at: at(isTeam ? 20 : 90), scope: { model: { display_name: 'Fable' } } }],
    }) }
  }
  const models = { default: 'opus', values: Object.fromEntries([['opus', 'claude-opus-5-5'], ['fable', 'claude-fable-5-2']]
    .map(([alias, id]) => [alias, { id, harness: { kind: 'claude', required: [], preferences: [], controls: true }, group: 'claude', level: 1, description: alias, options: {} }])) }
  const deps = { config: { ...config, ...withDaemonModelAliases({}, { ...config, models }) }, run, usageCache: collect => collect(),
    collectSeatUsage: request => collectSeatUsage({ ...request, installed: { claude: true }, deps: { run, fetchFn } }) }
  const { harnesses } = await probeSpawnAvailability({ env: {}, usage: true, deps })
  const rows = Object.fromEntries(harnesses.claude.models.map(m => [m.alias, m]))
  assert.deepEqual([rows.opus.account, rows.opus.usage.account, rows.opus.usage.status], ['team', 'team', 'ok'])
  assert.deepEqual([rows.fable.account, rows.fable.usage.account], ['max', 'max'])
  assert.deepEqual(rows.fable.usage.windows.map(w => w.name), ['weekly', 'weekly fable'])
})

test('a person with an account is offered it first and by default; anyone else sees it last, with whose it is', async t => {
  const { root, config } = lane()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { max, team } = config.accounts.claude.values
  const claude = { default: 'max', values: { theirs: { configRoot: join(root, 'theirs'), token: join(root, 'tokens', 'theirs') }, max, team }, people: { 'fleet:person': 'theirs' } }
  const model = (id, kind) => ({ id, harness: { kind, required: [], preferences: [], controls: true }, group: kind, level: 1, description: id, options: {} })
  const models = { default: 'gpt', values: { gpt: model('gpt-6', 'codex'), opus: model('claude-opus-5-5', 'claude') } }
  const full = { ...config, ...withDaemonModelAliases({}, { ...config, accounts: { claude }, models }) }
  const probe = async forPerson => {
    const reply = await probeSpawnAvailability({ env: {}, forPerson, usage: true, deps: { config: full, run, usageCache: async () => [] } })
    const { accounts, defaultAccount, models } = reply.harnesses.claude
    return [accounts.map(a => a.name), defaultAccount, reply.default?.alias, models[0].account]
  }
  assert.deepEqual(await probe('fleet:person'), [['theirs', 'max', 'team'], 'theirs', 'opus', 'theirs'])
  assert.deepEqual(await probe('fleet:owner'), [['max', 'team', 'theirs'], 'max', 'gpt', 'max'])
  assert.deepEqual(await probe(null), [['max', 'team', 'theirs'], 'max', 'gpt', 'max'])
})

// 2027-01-02: on a busy machine the login shells ran out of time, and all five
// programs were reported as missing.
test('a program that nobody got to look for is not called missing, and one shell looks for all of them', async () => {
  const shells = []
  const probe = answer => probeSpawnAvailability({ env: {}, deps: { config: { permissionProfiles: {} }, run: async (command, args = []) => {
    if (command === 'zsh' && /command -v/.test(args[1])) { shells.push(args[1]); return answer }
    return run(command, args)
  } } })
  const late = (await probe({ ok: false, stdout: 'tlda-path claude /bin/claude\n', stderr: '', error: 'no answer within 10 seconds' })).harnesses
  assert.equal(shells.length, 1)
  assert.equal(late.claude.binary.path, '/bin/claude', 'what it did find counts')
  assert.equal(late.codex.binary.reason, 'not-looked-up')
  assert.match(JSON.stringify(late.codex.binary), /no answer within 10 seconds/)
  const absent = (await probe({ ok: true, stdout: 'tlda-path claude /bin/claude\ntlda-path codex \n' })).harnesses
  assert.equal(absent.codex.binary.reason, 'binary-missing')
})
