// Machine, effort and seat are each a labelled `key: value` mint option in one
// row; typing an option's name unfolds its values.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  activeMintToken,
  applyMintCandidate,
  completeMintToken,
  focusMintOption,
  mintActiveOptionKey,
  mintCandidateDisplayLabel,
  mintMachineDisplayNames,
  mintOptionCandidates,
  mintOptionLabels,
  mintOptionSpecs,
  moveToMintField,
  parseMintInput,
  resolveMintMachineKey,
  splitMintOptions,
} from '../src/fleet/mint-input.ts'
import { spawnModelsFromCapabilitiesResponse } from '../shared/spawn-model-options.mjs'
import { normalizeSpawnRelayInput } from '../server/lib/spawn-relay-input.mjs'

const effort = { default: 'high', values: { low: {}, medium: {}, high: {} } }
const specs = mintOptionSpecs({ modelOptions: { effort }, machines: ['mini:testing', 'air:testing'], defaultMachine: 'mini:testing', accounts: ['max', 'team', 'dan'], defaultAccount: 'max' })

test('machine, the model\'s options and seat are one labelled row, in that order', () => {
  assert.deepEqual(Object.keys(specs), ['machine', 'effort', 'seat'])
  assert.deepEqual(mintOptionLabels(specs, parseMintInput('tlda kitty opus effort:low').options),
    [{ key: 'machine', value: 'mini', typed: false }, { key: 'effort', value: 'low', typed: true }, { key: 'seat', value: 'max', typed: false }])
  assert.deepEqual(Object.keys(mintOptionSpecs({ modelOptions: { effort }, machines: ['mini:testing'], accounts: [] })), ['effort'],
    'one machine and no accounts: nothing to choose there')
})

test('an option being typed shows what is typed, never its default as if chosen', () => {
  assert.equal(mintActiveOptionKey('eff', specs), 'effort')
  assert.equal(mintActiveOptionKey('effort:h', specs), 'effort')
  assert.equal(mintActiveOptionKey('seat:', specs), 'seat')
  assert.equal(mintActiveOptionKey('zzz', specs), null)
  assert.equal(mintActiveOptionKey('', specs), null)
  const labels = prefix => Object.fromEntries(mintOptionLabels(specs, parseMintInput(`tlda kitty opus ${prefix}`).options, prefix).map(row => [row.key, row]))
  assert.deepEqual(labels('eff').effort, { key: 'effort', value: '', typed: true }, 'starting the keyword clears the default')
  assert.deepEqual(labels('effort:').effort, { key: 'effort', value: '', typed: true }, 'an empty value is not the default')
  assert.deepEqual(labels('effort:h').effort, { key: 'effort', value: 'h', typed: true }, 'a partial value shows as typed')
  assert.deepEqual(labels('eff').machine, { key: 'machine', value: 'mini', typed: false }, 'other options keep their defaults')
  assert.deepEqual(mintOptionLabels(specs, { effort: '' })[1], { key: 'effort', value: '', typed: true }, 'a present empty token counts as typed even without an active prefix')
})

test('typing an option name unfolds its values; after the colon only values are offered', () => {
  assert.deepEqual(mintOptionCandidates('', specs), ['machine:', 'effort:', 'seat:'])
  assert.deepEqual(mintOptionCandidates('eff', specs), ['effort:', 'effort:low', 'effort:medium', 'effort:high'])
  assert.deepEqual(mintOptionCandidates('mac', specs), ['machine:', 'machine:mini', 'machine:air'])
  assert.deepEqual(mintOptionCandidates('machine:', specs), ['mini', 'air'])
  assert.deepEqual(mintOptionCandidates('seat:t', specs), ['team'])
})

test('unambiguous connected daemons use short host names and resolve back to exact daemon keys', () => {
  const connected = ['air:testing', 'mini:testing']
  assert.deepEqual(Object.fromEntries(mintMachineDisplayNames(connected)), {
    'air:testing': 'air',
    'mini:testing': 'mini',
  })
  assert.equal(resolveMintMachineKey('air', connected), 'air:testing')
  assert.equal(resolveMintMachineKey('mini', connected), 'mini:testing')
  assert.equal(resolveMintMachineKey('air:testing', connected), 'air:testing')
  assert.equal(resolveMintMachineKey('unknown', connected), null)

  // When two connected daemons share a host across different envs, fall back to full keys for them.
  const multiEnv = ['mini:testing', 'mini:stable', 'air:testing']
  assert.deepEqual(Object.fromEntries(mintMachineDisplayNames(multiEnv)), {
    'mini:testing': 'mini:testing',
    'mini:stable': 'mini:stable',
    'air:testing': 'air',
  })
  assert.equal(resolveMintMachineKey('mini', multiEnv), null, 'ambiguous host prefix must not guess')
  assert.equal(resolveMintMachineKey('mini:stable', multiEnv), 'mini:stable')
  assert.equal(resolveMintMachineKey('air', multiEnv), 'air:testing')

  const multiSpecs = mintOptionSpecs({ machines: ['mini:testing', 'mini:stable'], defaultMachine: 'mini:testing' })
  assert.deepEqual(mintOptionCandidates('machine:', multiSpecs), ['mini:testing', 'mini:stable'])
  assert.deepEqual(mintOptionCandidates('mac', multiSpecs), ['machine:', 'machine:mini:testing', 'machine:mini:stable'])
})

test('a disconnected machine stays selected and the sole remaining machine can be picked', () => {
  const options = parseMintInput('paper kitty opus machine:air').options
  const machines = ['mini:testing']
  const specs = mintOptionSpecs({ machines, machineTyped: true })
  assert.deepEqual(mintOptionLabels(specs, options), [{ key: 'machine', value: 'air', typed: true }])
  assert.deepEqual(mintOptionCandidates('machine:', specs), ['mini'])
  assert.equal(resolveMintMachineKey(options.machine, machines), null)
  assert.equal(resolveMintMachineKey(options.machine, [...machines, 'air:testing']), 'air:testing')
})

test('colon-bearing option values stay prefixed with key: on apply and display intact', () => {
  const multiSpecs = mintOptionSpecs({ machines: ['mini:testing', 'mini:stable'], defaultMachine: 'mini:testing' })

  // Applying a colon-bearing bare value after `machine:` must preserve `machine:`
  assert.equal(applyMintCandidate('tlda kitty opus machine:', 'mini:stable'), 'tlda kitty opus machine:mini:stable')
  assert.equal(applyMintCandidate('tlda kitty opus machine:mini', 'mini:stable'), 'tlda kitty opus machine:mini:stable')
  assert.equal(applyMintCandidate('tlda kitty opus machine:mini:t', 'mini:testing'), 'tlda kitty opus machine:mini:testing')
  // Applying an unfolded `machine:mini:stable` before typing `:` also keeps `machine:mini:stable`
  assert.equal(applyMintCandidate('tlda kitty opus mac', 'machine:mini:stable'), 'tlda kitty opus machine:mini:stable')
  // Replacing an existing `machine:` token with a colon-bearing value replaces in place
  assert.equal(applyMintCandidate('tlda kitty opus machine:mini:testing machine:mini:s', 'mini:stable'), 'tlda kitty opus machine:mini:stable')

  // Display formatting never strips colons inside bare values after `machine:`
  assert.deepEqual(mintCandidateDisplayLabel('mini:stable', 'machine:', multiSpecs), { text: 'mini:stable', isUnfoldedValue: false })
  assert.deepEqual(mintCandidateDisplayLabel('mini:testing', 'machine:m', multiSpecs), { text: 'mini:testing', isUnfoldedValue: false })
  // Before typing `:`, unfolded `machine:mini:stable` strips only the known `machine:` key
  assert.deepEqual(mintCandidateDisplayLabel('machine:mini:stable', 'mac', multiSpecs), { text: 'mini:stable', isUnfoldedValue: true })
  assert.deepEqual(mintCandidateDisplayLabel('machine:', 'mac', multiSpecs), { text: 'machine:', isUnfoldedValue: false })
  assert.deepEqual(mintCandidateDisplayLabel('effort:low', 'eff', specs), { text: 'low', isUnfoldedValue: true })
})

test('machine and seat route the mint and never reach the daemon as model options', () => {
  const parsed = parseMintInput('tlda kitty opus machine:air:testing effort:high seat:team')
  assert.deepEqual(splitMintOptions(parsed.options), { machine: 'air:testing', seat: 'team', modelOptions: { effort: 'high' } })
  const relayed = normalizeSpawnRelayInput({ type: 'spawn', model: 'opus', effort: 'high', claudeCenter: 'team', machine: 'air:testing' })
  assert.equal(relayed.claudeCenter, 'team')
  assert.deepEqual(relayed.modelOptions, { effort: 'high' }, 'the seat is not a model option')
  assert.equal(normalizeSpawnRelayInput({ claudeCenter: '../team' }).claudeCenter, undefined, 'only a plain account name passes')
})

test('clicking an option selects its current value and keeps later fields', () => {
  const defaults = ['doc', 'cat', 'opus']
  const typed = 'tlda kitty opus machine:mini:testing effort:high seat:max'
  const { text, start, end } = focusMintOption(typed, 'machine', defaults)
  assert.equal(text, typed)
  assert.equal(text.slice(start, end), 'mini:testing')
  assert.equal(completeMintToken(text, start, 'air:testing').text, typed.replace('mini:', 'air:'))
  assert.equal(focusMintOption('', 'effort', defaults).text, 'doc cat opus effort:')
})

test('availability carries the lane\'s Claude accounts and the default one to the panel', () => {
  const reply = { ok: true, machine_id: 'mini', capabilities: { harnesses: { claude: { kind: 'claude', available: true, defaultAccount: 'max', models: [{ alias: 'opus' }],
    accounts: [{ name: 'max', ok: true, usage: { status: 'ok' } }, { name: 'team', ok: false, reason: 'not-authenticated' }] } } } }
  const out = spawnModelsFromCapabilitiesResponse(reply)
  assert.deepEqual(out.claudeAccounts.map(a => [a.name, a.ok]), [['max', true], ['team', false]])
  assert.equal(out.defaultClaudeAccount, 'max')
})

test('a bare word after the model is an option name; accepting its completion replaces the word', () => {
  assert.deepEqual(activeMintToken('tlda kitty opus eff'), { pos: 4, prefix: 'eff' })
  assert.equal(applyMintCandidate('tlda kitty opus eff', 'effort:'), 'tlda kitty opus effort:')
  assert.equal(applyMintCandidate('tlda kitty opus seat:max eff', 'effort:low'), 'tlda kitty opus seat:max effort:low')
  assert.equal(applyMintCandidate('tlda kitty opus effort:low effort:h', 'high'), 'tlda kitty opus effort:high')
  assert.equal(applyMintCandidate('tlda kitty opus effort:low ', 'seat:team'), 'tlda kitty opus effort:low seat:team')
  assert.deepEqual(activeMintToken('tlda kit'), { pos: 2, prefix: 'kit' })
})

test('choosing a machine with no project yet leaves the project empty, not the suggested name', () => {
  const defaults = ['', 'rumble', '']
  const picked = applyMintCandidate(focusMintOption('', 'machine', defaults).text, 'mini')
  assert.equal(picked, 'machine:mini')
  assert.equal(parseMintInput(picked).project, '')
  assert.equal(moveToMintField(picked, 2, defaults).text, 'machine:mini ', 'a name cannot come before a project, so this asks for the project')
  // With a project to suggest, the same choice still fills all three.
  assert.equal(applyMintCandidate(focusMintOption('', 'machine', ['deck', 'rumble', 'opus']).text, 'mini'), 'deck rumble opus machine:mini')
})

test('returning to a Mint field selects it without changing what will launch', () => {
  const defaults = ['deck', 'rumble', 'opus']
  const typed = 'garden gardener opus machine:checks'
  for (const [pos, active] of [[1, 'garden'], [2, 'gardener'], [3, 'opus'], [4, 'checks']]) {
    const { text, start, end } = moveToMintField(typed, pos, defaults)
    assert.equal(text, typed)
    assert.equal(text.slice(start, end), active)
    assert.equal(activeMintToken(text.slice(0, start)).pos, pos)
    const next = completeMintToken(text, start, 'replacement')
    assert.equal(next.text, typed.slice(0, start) + 'replacement' + typed.slice(end))
    assert.equal(next.start, start + 'replacement'.length)
  }
  const empty = moveToMintField('machine:mini', 1, defaults)
  assert.equal(completeMintToken(empty.text, empty.start, 'deck').text, 'machine:mini deck')
  assert.deepEqual(activeMintToken(empty.text), { pos: 1, prefix: '' }, 'every project is offered')
  assert.equal(moveToMintField('', 4, defaults).text, 'deck rumble opus effort:')
})
