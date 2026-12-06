import assert from 'node:assert/strict'
import test from 'node:test'

import { LOW_SEAT_PERCENT_LEFT, flattenAvailableSpawnModels, seatMintVerdict, seatUsageLines, seatUsageLinesFromSeats, seatUsageSummary } from './spawn-model-options.mjs'
import { resolveFreshSpawnAvailabilityModels } from '../server/lib/spawn-availability-models.mjs'

const NOW = Date.parse('2026-11-29T12:00:00Z')
const HOUR = 3_600_000

test('a seat reads both 5h and weekly windows with left percent and reset time, and labels single windows', () => {
  const ok = seatUsageSummary({ status: 'ok', windows: [
    { name: '5h', usedPercent: 40, resetsAtMs: NOW + 2 * HOUR + 10 * 60_000 },
    { name: 'weekly', usedPercent: 85, resetsAtMs: NOW + 50 * HOUR },
  ] }, NOW)
  assert.deepEqual(ok, {
    exhausted: false,
    known: true,
    leftPercent: 15,
    text: '5h 60% left (resets in 2h 10m) · weekly 15% left (resets in 2d 2h)',
    detail: '5h 40% used, weekly 85% used',
  })
  const exhausted = seatUsageSummary({ status: 'exhausted', windows: [{ name: 'weekly', usedPercent: 100, resetsAtMs: NOW + 3 * HOUR }] }, NOW)
  assert.deepEqual([exhausted.exhausted, exhausted.text], [true, 'exhausted · weekly 0% left (resets in 3h 0m)'])
  const unknown = seatUsageSummary({ status: 'unknown', reason: 'this login cannot read usage (HTTP 403)' }, NOW)
  assert.deepEqual(unknown, { exhausted: false, known: false, text: 'usage unknown', detail: 'this login cannot read usage (HTTP 403)' })
  assert.equal(seatUsageSummary(null), null, 'no probe, no line')
})

test('claude, codex, and agy seats display both 5h and weekly windows in consistent order, and label single windows', () => {
  const seats = [
    {
      harness: 'claude',
      account: 'team',
      status: 'ok',
      windows: [
        { name: '5h', usedPercent: 25, resetsAtMs: NOW + 2 * HOUR },
        { name: 'weekly', usedPercent: 62, resetsAtMs: NOW + 24 * HOUR },
      ],
    },
    {
      harness: 'codex',
      account: null,
      status: 'ok',
      windows: [
        { name: '5h', usedPercent: 0, resetsAtMs: NOW + 4 * HOUR + 12 * 60_000 },
        { name: 'weekly', usedPercent: 95, resetsAtMs: NOW + 95 * HOUR },
      ],
    },
    {
      harness: 'agy',
      account: null,
      label: 'agy (Gemini)',
      status: 'ok',
      // Deliberately reversed order in input payload: weekly before 5h.
      windows: [
        { name: 'weekly', usedPercent: 13, resetsAtMs: NOW + (6 * 24 + 14) * HOUR },
        { name: '5h', usedPercent: 36, resetsAtMs: NOW + 68 * 60_000 },
      ],
    },
    {
      harness: 'agy',
      account: '3p',
      label: 'agy (Claude/GPT)',
      status: 'ok',
      // Unused agy 3p buckets carry epoch 0 ("1970-01-01T00:00:00Z") or null reset.
      windows: [
        { name: '5h', usedPercent: 0, resetsAtMs: 0 },
        { name: 'weekly', usedPercent: 0, resetsAtMs: null },
      ],
    },
  ]
  assert.deepEqual(seatUsageLinesFromSeats(seats, NOW), [
    '- claude account team: 5h 75% left (resets in 2h 0m) · weekly 38% left (resets in 1d 0h)',
    '- codex: 5h 100% left (resets in 4h 12m) · weekly 5% left (resets in 3d 23h)',
    '- agy: 5h 64% left (resets in 1h 8m) · weekly 87% left (resets in 6d 14h)',
    '- agy (Claude/GPT): 5h 100% left · weekly 100% left',
  ])
  const singleCodex = seatUsageSummary({ status: 'ok', windows: [{ name: 'weekly', usedPercent: 95, resetsAtMs: NOW + 95 * HOUR }] }, NOW)
  assert.equal(singleCodex.text, 'weekly 5% left (resets in 3d 23h)')
  const codexExhausted5h = seatUsageSummary({
    status: 'exhausted',
    windows: [
      { name: '5h', usedPercent: 100, resetsAtMs: NOW + HOUR },
      { name: 'weekly', usedPercent: 62, resetsAtMs: NOW + 24 * HOUR },
    ],
  }, NOW)
  assert.equal(codexExhausted5h.text, 'exhausted · 5h 0% left (resets in 1h 0m) · weekly 38% left (resets in 1d 0h)')
})

const capabilities = {
  machine: 'mini',
  harnesses: {
    codex: { kind: 'codex', available: true, usage: { status: 'exhausted', windows: [{ name: 'weekly', usedPercent: 100, resetsAtMs: NOW + HOUR }] },
      models: [{ alias: 'gpt-6', id: 'gpt-6' }] },
    claude: { kind: 'claude', available: true, usage: { status: 'unknown', reason: 'no Claude login found where a launch reads it' },
      accounts: [{ name: 'team', ok: true, usage: { status: 'unknown', reason: 'this login cannot read usage (HTTP 403)' } }],
      models: [{ alias: 'opus', id: 'claude-opus-5-5' }] },
    goose: { kind: 'goose', available: false, models: [] },
  },
}

test('every available seat gets a line, each declared Claude account included, an exhausted one marked', () => {
  assert.deepEqual(seatUsageLines(capabilities, NOW), [
    '- codex: exhausted · weekly 0% left (resets in 1h 0m) ⚠️',
    '- claude (login in place): usage unknown — no Claude login found where a launch reads it',
    '- claude account team: usage unknown — this login cannot read usage (HTTP 403)',
  ])
})

test('each model carries the seat it launches on, so a chooser can show it', () => {
  const { models } = flattenAvailableSpawnModels(capabilities)
  assert.equal(models.find(m => m.alias === 'gpt-6').usage.status, 'exhausted')
  assert.equal(models.find(m => m.alias === 'opus').usage.status, 'unknown')
})

// Skip, #10966819: "refuse. warn when low, refuse when empty unless passed some
// kind of force arg".
test('a mint onto an exhausted seat is refused unless forced; a low one warns; unknown and ok are silent', () => {
  const NOW = Date.parse('2026-11-29T12:00:00Z')
  const seat = (status, usedPercent) => ({ status, windows: [{ name: '5h', usedPercent, resetsAtMs: NOW + 3_600_000 }] })
  const exhausted = seatMintVerdict(seat('exhausted', 100), { label: "gpt-6's", now: NOW })
  assert.match(exhausted.refuse, /^gpt-6's seat is exhausted \(5h 100% used; exhausted · 5h 0% left \(resets in 1h 0m\)\)\. .*Pass force to mint anyway\.$/)
  assert.equal(exhausted.warn, undefined)
  const forced = seatMintVerdict(seat('exhausted', 100), { force: true, label: "gpt-6's", now: NOW })
  assert.equal(forced.refuse, undefined)
  assert.match(forced.warn, /exhausted.*Minted anyway \(force\)/)
  assert.match(seatMintVerdict(seat('ok', 100 - LOW_SEAT_PERCENT_LEFT), { now: NOW }).warn, /seat is low \(5h 10% left \(resets in 1h 0m\)\)/)
  assert.equal(seatMintVerdict(seat('ok', 100 - LOW_SEAT_PERCENT_LEFT - 1), { now: NOW }), null, '11% left is not low')
  assert.equal(seatMintVerdict({ status: 'unknown', reason: 'provider rate-limited this check (HTTP 429)' }), null)
  assert.equal(seatMintVerdict(null), null, 'no reading is never a refusal')
  assert.equal(LOW_SEAT_PERCENT_LEFT, 10)
})

test('the Mint UI\'s request asks the daemon for usage, and only when asked', async () => {
  const sent = []
  const common = {
    userId: 'fleet:me',
    fleetStore: { getAgent: async () => ({ id: 'fleet:me' }), resolveAgent: async () => ({ id: 'fleet:me' }) },
    daemonConnections: new Map([['mini', {}]]),
    resolveSpawnMachine: async () => ({ machine_id: 'mini', env_name: 'testing', source: 'test' }),
    sendDaemonEphemeral: async (machine, op, params) => { sent.push(params); return capabilities },
    onDaemonMissing() {},
  }
  await resolveFreshSpawnAvailabilityModels({ ...common, usage: true })
  await resolveFreshSpawnAvailabilityModels(common)
  assert.deepEqual(sent.map(p => p.usage ?? false), [true, false], JSON.stringify(sent))
})

test('a reading past its reset time never refuses: the window it was exhausted in has come back', () => {
  const NOW = Date.parse('2026-11-29T12:00:00Z')
  const exhausted = resetsAtMs => ({ status: 'exhausted', windows: [{ name: 'weekly', usedPercent: 100, resetsAtMs }, { name: '5h', usedPercent: 40, resetsAtMs: NOW + 3_600_000 }] })
  assert.ok(seatMintVerdict(exhausted(NOW + 60_000), { now: NOW }).refuse, 'before its reset it refuses')
  const after = seatUsageSummary(exhausted(NOW - 60_000), NOW)
  assert.deepEqual([after.known, after.exhausted, after.detail], [false, false, 'the last reading is past its reset time; it is being read again'])
  assert.equal(seatMintVerdict(exhausted(NOW - 60_000), { now: NOW }), null, 'after its reset it is unknown: no refusal')
  // An ok reading only drops its past windows; the rest still count.
  const low = { status: 'ok', windows: [{ name: 'weekly', usedPercent: 99, resetsAtMs: NOW - 1 }, { name: '5h', usedPercent: 95, resetsAtMs: NOW + 3_600_000 }] }
  assert.equal(seatUsageSummary(low, NOW).leftPercent, 5)
  assert.match(seatMintVerdict(low, { now: NOW }).warn, /seat is low \(5h 5% left/)
})

test('explicit group ordering keeps opus-agy below muse/claude/codex and per-model usage overrides harness usage', () => {
  const agy3p = { harness: 'agy', account: '3p', label: 'agy (Claude/GPT)', status: 'ok', windows: [{ name: 'weekly', usedPercent: 11, resetsAtMs: NOW + 48 * HOUR }] }
  const agyGem = { harness: 'agy', account: null, label: 'agy (Gemini)', status: 'ok', windows: [{ name: 'weekly', usedPercent: 0, resetsAtMs: NOW + 48 * HOUR }] }
  const caps = {
    machine: 'mini',
    harnesses: {
      agy: {
        kind: 'agy', available: true, usage: agyGem,
        models: [
          { alias: 'opus-agy', id: 'claude-opus-5-5', group: 'gemini', level: 2, usage: agy3p },
          { alias: 'neon', id: 'gemini-4-neon', group: 'gemini', level: 1 },
        ],
      },
      codex: { kind: 'codex', available: true, models: [{ alias: 'sol', id: 'gpt-6.2-sol', group: 'codex', aliasOf: 'sol62' }, { alias: 'sol62', id: 'gpt-6.2-sol', group: 'codex', aliasedBy: 'sol' }] },
      claude: { kind: 'claude', available: true, models: [{ alias: 'opus', id: 'claude-opus-5-5', group: 'claude' }] },
      muse: { kind: 'muse', available: true, models: [{ alias: 'muse', id: 'muse-spark-1.3-contributor', group: 'muse' }] },
    },
  }
  const flat = flattenAvailableSpawnModels(caps)
  assert.deepEqual(flat.aliases, ['muse', 'opus', 'sol', 'sol62', 'neon', 'opus-agy'])
  assert.equal(flat.models.find(m => m.alias === 'opus-agy').usage.account, '3p')
  assert.equal(flat.models.find(m => m.alias === 'neon').usage.account, null)
  assert.equal(flat.models.find(m => m.alias === 'sol').aliasOf, 'sol62')
  assert.equal(flat.models.find(m => m.alias === 'sol62').aliasedBy, 'sol')

  const staleSummary = seatUsageSummary({ ...agy3p, stale: true, observedAt: NOW - 15 * 60_000 }, NOW)
  assert.match(staleSummary.text, /weekly 89% left \(resets in 2d 0h\) · as of 15m ago/)
})
