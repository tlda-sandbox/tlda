import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { chooseChecks, compareSelection, incompleteCases } from '../bin/release-selection.mjs'

const all = 'chat,writing,end,agents,voice,panels,actions,marks,reading,classroom,settings'.split(',')
const select = files => chooseChecks(files, all)
test('combine features, keep chat and concurrent writing and list reasons', () => {
  const result = select(['src/voiceTransitions.mjs', 'src/shapes/FleetAgentDirectoryRow.tsx'])
  assert.deepEqual(new Set(result.checks), new Set(['chat', 'end', 'writing', 'voice', 'agents']))
  for (const file of ['voiceTransitions', 'FleetAgentDirectoryRow']) assert.ok(result.reasons.some(s => s.includes(file)))
  assert.deepEqual(new Set(select([]).checks), new Set(['chat', 'end', 'writing']))
})
test('one uncertain member, a cross-cutting edit or a missing check expands to the entire suite', () => {
  for (const file of ['src/unknown.tsx', 'src/App.tsx', 'server/unified-server.mjs', 'pnpm-lock.yaml', 'tests/release-checks/check.mjs']) {
    const result = select(['src/voiceTransitions.mjs', file])
    assert.deepEqual(result.checks, all)
    assert.ok(result.reasons.some(reason => reason.includes(file)))
  }
  assert.deepEqual(chooseChecks(['src/voiceTransitions.mjs'], ['chat', 'writing', 'end', 'agents']).checks,
    ['chat', 'writing', 'end', 'agents'])
})
test('registration through a known consumer expands checks without narrowing an edit to that container', () => {
  const matrix = [...all, 'layout', 'front']
  const via = new Map([['src/SvgDocument.tsx', 'layout panels']])
  const result = chooseChecks(['src/shapes/FleetAgentsShape.tsx'], matrix, via)
  assert.ok(result.checks.includes('agents'))
  assert.ok(result.checks.includes('layout'))
  assert.ok(!result.checks.includes('marks'))
  assert.equal(chooseChecks(['src/SvgDocument.tsx'], matrix, via).checks, matrix)
  assert.deepEqual(select(['docs/live-deploy.md']).checks, select([]).checks)
  assert.deepEqual(select(['config/other.md']).checks, all)
})
test('comparison names misses and never treats an empty or failed job as a pass', () => {
  const good = { check: 'chat', screen: 'laptop', steps: [{ name: 'ok', ok: true }] }
  const failure = { ...good, check: 'marks', steps: [{ name: 'follow', ok: false }] }
  assert.deepEqual(compareSelection([good, failure], ['chat']), ['marks/laptop follow'])
  assert.deepEqual(compareSelection([good, { ...good, check: 'marks', steps: [] }], ['chat']), ['marks/laptop no steps'])
  assert.deepEqual(compareSelection([good, { ...failure, steps: [{ ok: false, knownFault: true }] }], ['chat']), [])
  assert.deepEqual(compareSelection([{ ...good, error: 'no browser' }], ['marks']), ['chat/laptop no browser'])
})
test('a duplicate result cannot stand in for a missing browser or setting', () => {
  const one = { check: 'chat', screen: 'laptop', settings: 'changed', run: 1, steps: [{ name: 'a', ok: true }] }
  const two = { ...one, screen: 'ipad' }
  assert.deepEqual(incompleteCases([one, two], [two, one]), [])
  assert.deepEqual(incompleteCases([one, two], [one, one]), [
    'Unexpected or repeated case chat/laptop/changed/1', 'Missing case chat/ipad/changed/1',
  ])
  assert.deepEqual(incompleteCases([one], [{ ...one, steps: [] }]), ['chat/laptop/changed/1 no steps'])
})
test('the real command expands a missing revision and compares in one full job', () => {
  const run = (...args) => execFileSync(process.execPath, ['bin/release-checks.mjs', 'HEAD', '--dry-run', ...args],
    { encoding: 'utf8', env: { ...process.env, TLDA_CHECKS_RUN: process.execPath } })
  const full = /\((\d+) planned/.exec(run())[1]
  const compared = run('--compare', 'HEAD')
  assert.ok(compared.includes(full + ' planned'))
  assert.match(compared, /Comparison only/)
  assert.match(run('--affected', 'HEAD'), /\(8 planned/)
  const fallback = run('--affected', 'does-not-exist-release-checks')
  assert.match(fallback, /[Ff]ull suite/)
  assert.ok(fallback.includes(full + ' planned'))
})
