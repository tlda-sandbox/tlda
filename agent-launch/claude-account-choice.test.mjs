// When nobody picked a Claude account, an agent uses the owner's account whose
// week ends first and that has usage for its model. Readings come through the
// real collector, so the token-file match that guards a held reading applies.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { automaticWakeAccount } from '../daemon/wake-center.mjs'
import { mintSeatVerdictFrom } from '../daemon/mint-seat-verdict.mjs'
import { seatUsageSummary } from '../shared/spawn-model-options.mjs'
import { chooseClaudeAccount, claudeAccountOwners, claudeWaitWarning, personClaudeAccount, personDefaultModel } from './claude-account-choice.mjs'
import { withDaemonModelAliases } from './permission-ledger.mjs'
import { collectSeatUsage } from './provider-usage.mjs'

const NOW = Date.parse('2026-11-29T12:00:00Z')
const HOUR = 3_600_000
const iso = hours => new Date(NOW + hours * HOUR).toISOString()
const OPUS = { id: 'claude-opus-5-5', alias: 'opus' }
const FABLE = { id: 'claude-fable-5-2', alias: 'fable' }

// What the provider answers: percent used, and hours until each reset.
function answer({ five = 0, fiveIn = 3, week = 0, weekIn = 48, fable }) {
  return {
    five_hour: { utilization: five, resets_at: iso(fiveIn) },
    seven_day: { utilization: week, resets_at: weekIn === null ? null : iso(weekIn) },
    ...(fable === undefined ? {} : { limits: [
      { kind: 'session', percent: five, resets_at: iso(fiveIn), scope: null },
      { kind: 'weekly_all', percent: week, resets_at: weekIn === null ? null : iso(weekIn), scope: null },
      { kind: 'weekly_scoped', group: 'weekly', percent: fable, scope: { model: { id: null, display_name: 'Fable' } } },
    ] }),
  }
}

async function setup(t, answers, { people, defaultName = 'alpha' } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'account-choice-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const values = {}
  for (const name of Object.keys(answers)) {
    values[name] = { configRoot: path.join(home, name), token: path.join(home, `${name}.token`) }
    mkdirSync(path.join(home, name, 'app', 'claude'), { recursive: true })
    writeFileSync(values[name].token, `token-${name}`)
  }
  const accounts = { claude: { default: defaultName, values, ...(people ? { people } : {}) } }
  const seats = await collectSeatUsage({ config: { accounts }, installed: { claude: true }, env: {}, home, deps: {
    run: async () => ({ ok: false }), now: () => NOW,
    fetchFn: async (_url, { headers }) => {
      const reply = answers[headers.Authorization.replace('Bearer token-', '')]
      return reply ? { ok: true, status: 200, text: async () => JSON.stringify(answer(reply)) } : { ok: false, status: 429, text: async () => '' }
    },
  } })
  const context = { accounts, home, seats, fresh: true, now: NOW }
  return { ...context, choose: (model, more = {}) => chooseClaudeAccount({ ...context, model, ...more }) }
}

test('the account whose week ends first is used while it has usage, whatever the default is', async t => {
  const { choose } = await setup(t, { alpha: { week: 10, weekIn: 100 }, beta: { week: 80, weekIn: 20 } })
  const choice = choose(OPUS)
  assert.deepEqual([choice.center, choice.fellBack], ['beta', false])
  assert.match(choice.reason, /resets 2026-11-30T08:00Z/)
})

test('an account out in either window is passed over; the five-hour reset does not decide the order', async t => {
  assert.equal((await setup(t, { alpha: { weekIn: 100 }, beta: { five: 100, weekIn: 20 } })).choose(OPUS).center, 'alpha')
  assert.equal((await setup(t, { alpha: { weekIn: 100 }, beta: { week: 100, weekIn: 20 } })).choose(OPUS).center, 'alpha')
  assert.equal((await setup(t, { alpha: { fiveIn: 1, weekIn: 100 }, beta: { fiveIn: 4, weekIn: 20 } })).choose(OPUS).center, 'beta')
})

test('Fable\'s own allowance decides for Fable and for nothing else', async t => {
  const f = await setup(t, { alpha: { week: 40, weekIn: 100, fable: 10 }, beta: { week: 40, weekIn: 20, fable: 100 } })
  assert.equal(f.choose(FABLE).center, 'alpha')
  assert.equal(f.choose(OPUS).center, 'beta')
  // The seat check agrees: beta refuses a Fable mint and accepts an Opus one.
  const verdict = modelSpec => mintSeatVerdictFrom({ modelSpec: { harness: 'claude', ...modelSpec }, mintClaudeCenter: 'beta',
    spawnConfig: { accounts: f.accounts, agentConfigDir: path.join(f.home, 'alpha', 'app') } }, f.seats, { now: NOW, fresh: true, env: {} }).verdict
  assert.match(verdict(FABLE).refuse, /weekly fable 0% left/)
  assert.equal(verdict(OPUS), null)
  const whole = seatUsageSummary(f.seats.find(s => s.account === 'beta'), NOW)
  assert.deepEqual([whole.exhausted, whole.leftPercent], [false, 60])
  assert.match(whole.text, /weekly fable 0% left \(resets in 20h/)
})

test('with every account out, the one that comes back first is used', async t => {
  const { choose } = await setup(t, { alpha: { week: 100, weekIn: 100 }, beta: { five: 100, fiveIn: 2, weekIn: 120 } })
  const choice = choose(OPUS)
  assert.equal(choice.center, 'beta')
  assert.match(choice.reason, /every account is out.*back first/)
  assert.equal(choice.waits, true)
  assert.match(claudeWaitWarning(choice), /beta: every account is out of usage for opus; this one is back first \(resets 2026-11-29T14:00Z\)\. The agent starts now/)
  // Out in both windows, an account is back only when the later one resets.
  const both = await setup(t, { alpha: { five: 100, fiveIn: 1, week: 100, weekIn: 90 }, beta: { week: 100, weekIn: 50 } })
  assert.equal(both.choose(OPUS).center, 'beta')
})

test('a missing or outdated reading uses the default and says so', async t => {
  const missing = await setup(t, { alpha: { weekIn: 100 }, beta: null })
  assert.deepEqual([missing.choose(OPUS).center, missing.choose(OPUS).fellBack], ['alpha', true])
  assert.match(missing.choose(OPUS).reason, /no current usage reading for beta/)
  const f = await setup(t, { alpha: { weekIn: 100 }, beta: { weekIn: 20 } })
  assert.equal(f.choose(OPUS, { fresh: false }).center, 'beta', 'a held reading counts while its week runs')
  assert.match(f.choose(OPUS, { fresh: false, now: NOW + 21 * HOUR }).reason, /no current usage reading for beta/)
  assert.deepEqual([f.choose(OPUS, { seats: null }).center, f.choose(OPUS, { seats: null }).fellBack], ['alpha', true])
  writeFileSync(f.accounts.claude.values.beta.token, 'another login')
  assert.equal(f.choose(OPUS).fellBack, true, 'a reading of another login is no reading')
})

test('a default known to be out gives way to a known good account although a third is unread', async t => {
  const { choose } = await setup(t, { alpha: { week: 100 }, beta: { weekIn: 60 }, gamma: null })
  assert.deepEqual([choose(OPUS).center, choose(OPUS).fellBack], ['beta', false])
})

test('an account whose week has not started waits behind one that is running', async t => {
  assert.equal((await setup(t, { alpha: { weekIn: null }, beta: { weekIn: 100 } })).choose(OPUS).center, 'beta')
})

test('an account with no copy of the project\'s lane is not chosen for a new agent', async t => {
  const f = await setup(t, { alpha: { weekIn: 100 }, beta: { weekIn: 20 } })
  const agentConfigDir = path.join(f.home, 'alpha', 'app')
  assert.equal(f.choose(OPUS, { agentConfigDir }).center, 'beta')
  rmSync(path.join(f.home, 'beta', 'app'), { recursive: true })
  assert.equal(f.choose(OPUS, { agentConfigDir }).center, 'alpha')
})

test('another person\'s account is never chosen, even when every other one is out', async t => {
  const people = { 'fleet:person': 'beta' }
  assert.equal((await setup(t, { alpha: { week: 100, weekIn: 90 }, beta: { weekIn: 5 } }, { people })).choose(OPUS).center, 'alpha')
  const three = await setup(t, { alpha: { week: 100, weekIn: 90 }, beta: { weekIn: 5 }, gamma: { week: 100, weekIn: 50 } }, { people })
  assert.equal(three.choose(OPUS).center, 'gamma')
  const owner = await setup(t, { alpha: { weekIn: 5 }, beta: { weekIn: 50 } }, { people: { 'fleet:owner': 'alpha' } })
  assert.equal(owner.choose(OPUS).center, 'alpha', 'the default stays the owner\'s when they are listed too')
})

test('a wake chooses again only for an agent whose account nobody picked', async t => {
  const f = await setup(t, { alpha: { weekIn: 100 }, beta: { weekIn: 20 }, theirs: { weekIn: 5 } }, { people: { 'fleet:person': 'theirs' } })
  const facts = recipe => ({
    launchRecipe: { kind: 'claude', modelSpec: OPUS, claudeCenter: 'alpha', claudeCenterSource: 'default', ...recipe },
    processState: { harness: 'claude' }, sessionId: 's', sessionPath: '/example/s.jsonl',
  })
  const wake = (recipe, more) => automaticWakeAccount({ ...f, ...more, facts: facts(recipe) })?.center ?? null
  assert.equal(wake({}), 'beta')
  assert.equal(wake({ claudeCenterSource: 'explicit' }), null)
  assert.equal(wake({ claudeCenterSource: 'person', claudeCenter: 'theirs' }), null)
  assert.equal(wake({ claudeCenter: 'theirs' }), null, 'an agent on another person\'s account stays there')
  assert.equal(wake({ for: 'fleet:person' }), null)
  assert.equal(wake({ claudeCenter: undefined }), null)
  assert.equal(wake({ modelSpec: { id: 'muse-large' } }), null)
  assert.equal(automaticWakeAccount({ ...f, facts: { ...facts({}), sessionPath: null } }), null)
})

test('a mint from before the pick was recorded moves only off an account that is out', async t => {
  const recipe = { kind: 'claude', modelSpec: FABLE, claudeCenter: 'alpha' }
  const facts = { launchRecipe: recipe, processState: { harness: 'claude' }, sessionId: 's', sessionPath: '/example/s.jsonl' }
  const good = await setup(t, { alpha: { weekIn: 100, fable: 50 }, beta: { weekIn: 20, fable: 0 } })
  assert.equal(automaticWakeAccount({ ...good, facts }), null)
  const out = await setup(t, { alpha: { weekIn: 100, fable: 100 }, beta: { weekIn: 200, fable: 0 } })
  assert.equal(automaticWakeAccount({ ...out, facts }).center, 'beta')
  assert.equal(automaticWakeAccount({ ...out, facts, model: OPUS }), null, 'the wake\'s model decides')
})

test('with no model named, an agent for a person with a Claude account is a Claude agent', async t => {
  const f = await setup(t, { alpha: {}, beta: {} }, { people: { 'fleet:person': 'beta' } })
  const row = (id, kind, level) => ({ id, harness: { kind, required: [], preferences: [], controls: true }, group: kind, level, description: id, options: {} })
  const config = (defaultModel, more = {}) => withDaemonModelAliases({}, { accounts: f.accounts, agentConfigDir: path.join(f.home, 'alpha', 'app'), ...more,
    models: { default: defaultModel, values: { opus: row('claude-opus-5-5', 'claude', 4), haiku: row('claude-haiku-5-5', 'claude', 1), sol: row('gpt-6', 'codex', 1) } } })
  const pick = (cfg, forPerson = 'fleet:person') => personDefaultModel({ config: cfg, forPerson, home: f.home })
  assert.equal(pick(config('sol')), 'opus', 'the first Claude model listed')
  assert.equal(pick(config('haiku')), 'haiku', 'a Claude default stays')
  assert.equal(pick(config('sol'), 'fleet:someone'), null)
  assert.equal(pick(config('sol'), null), null)
  assert.equal(pick(config('sol', { agentConfigDir: path.join(f.home, 'elsewhere') })), null, 'no account applies there')
  assert.deepEqual([claudeAccountOwners({ ...f, center: 'beta' }), claudeAccountOwners({ ...f, center: 'alpha' })], [['fleet:person'], []])
})

test('a person\'s start stays on their account, and waits when it is out for the model', async t => {
  const f = await setup(t, { alpha: { weekIn: 5 }, beta: { weekIn: 50, fable: 100 } }, { people: { 'fleet:person': 'beta' } })
  const own = model => personClaudeAccount({ ...f, center: 'beta', model })
  assert.deepEqual([own(OPUS).center, own(OPUS).waits], ['beta', undefined])
  assert.deepEqual([own(FABLE).center, own(FABLE).waits], ['beta', true])
  assert.match(claudeWaitWarning(own(FABLE)), /beta: out of usage for fable \(resets 2026-12-01T14:00Z\)\. The agent starts now/)
  assert.equal(personClaudeAccount({ ...f, center: 'beta', model: FABLE, seats: null }).waits, undefined)
})
