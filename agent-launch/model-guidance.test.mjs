import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { loadModelGuidance, modelTagsForModel, selectModelGuidance, stripModelMarkers } from './model-guidance.mjs'
import { buildCmd as buildClaudeCmd } from './harness/claude.mjs'
import { buildCmd as buildCodexCmd } from './harness/codex.mjs'
import { prepareAgyFleetBundle } from './harness/agy.mjs'
import { prepareFleetConfig as prepareMuseFleetConfig } from './harness/muse.mjs'

const SAMPLE_MODEL_GUIDANCE = `### Effort check {.opus .astra}

Do not take shortcuts on multi-file audits.

::: {.gemini}
**Gemini note:** Verify file state before asserting completion.
:::

::: {.neon}
**Neon specifics:** Keep status replies crisp.
:::

::: {.wonder}
**Wonder note:** Follow structured steps.
:::

::: {.wonderful}
**Wonderful note:** Stay strictly aligned with the supplied outline.
:::
`

test('modelTagsForModel maps aliases and canonical model IDs cleanly', () => {
  assert.deepEqual(modelTagsForModel('opus'), ['opus'])
  assert.deepEqual(modelTagsForModel('opus-agy'), ['opus'])
  assert.deepEqual(modelTagsForModel('claude-opus-5-5'), ['opus'])
  assert.deepEqual(modelTagsForModel('fable'), ['fable'])
  assert.deepEqual(modelTagsForModel('fable52'), ['fable'])
  assert.deepEqual(modelTagsForModel('claude-fable-5-2'), ['fable'])
  assert.deepEqual(modelTagsForModel('sonnet'), ['sonnet'])
  assert.deepEqual(modelTagsForModel('haiku'), ['haiku'])
  assert.deepEqual(modelTagsForModel('astra'), ['astra'])
  assert.deepEqual(modelTagsForModel('astra62'), ['astra'])
  assert.deepEqual(modelTagsForModel('gpt-6.2-astra'), ['astra'])
  assert.deepEqual(modelTagsForModel('sol62'), ['sol'])
  assert.deepEqual(modelTagsForModel('gpt-6.2-sol'), ['sol'])
  assert.deepEqual(modelTagsForModel('luna'), ['luna'])
  assert.deepEqual(modelTagsForModel('luna-api'), ['luna'])
  assert.deepEqual(modelTagsForModel('gpt-6-luna'), ['luna'])
  assert.deepEqual(modelTagsForModel('neon'), ['gemini', 'neon'])
  assert.deepEqual(modelTagsForModel('gemini-4-neon'), ['gemini', 'neon'])
  assert.deepEqual(modelTagsForModel('carbon'), ['gemini', 'carbon'])
  assert.deepEqual(modelTagsForModel('gemini-4-carbon'), ['gemini', 'carbon'])
  assert.deepEqual(modelTagsForModel('hydrogen'), ['gemini', 'hydrogen'])
  assert.deepEqual(modelTagsForModel('wonder'), ['wonder'])
  assert.deepEqual(modelTagsForModel('muse-wonder-1.0'), ['wonder'])
  assert.deepEqual(modelTagsForModel('wonderful'), ['wonderful'])
  assert.deepEqual(modelTagsForModel('muse-wonder-full-1.0'), ['wonderful'])
  assert.deepEqual(modelTagsForModel('unknown-model'), [])
  assert.deepEqual(modelTagsForModel(''), [])
})

test('selectModelGuidance filters by model tags and strips outer fence and heading markers', () => {
  const opusText = selectModelGuidance(SAMPLE_MODEL_GUIDANCE, 'claude-opus-5-5')
  assert.match(opusText, /### Effort check\n\nDo not take shortcuts/)
  assert.doesNotMatch(opusText, /\{\.opus/)
  assert.doesNotMatch(opusText, /Gemini note/)

  const neonText = selectModelGuidance(SAMPLE_MODEL_GUIDANCE, ['gemini', 'neon'])
  assert.match(neonText, /Gemini note/)
  assert.match(neonText, /Neon specifics/)
  assert.doesNotMatch(neonText, /Effort check/)
  assert.doesNotMatch(neonText, /:::/)

  const wonderText = selectModelGuidance(SAMPLE_MODEL_GUIDANCE, 'muse-wonder-1.0')
  assert.match(wonderText, /Wonder note/)
  assert.doesNotMatch(wonderText, /Wonderful note/)

  const wonderfulText = selectModelGuidance(SAMPLE_MODEL_GUIDANCE, 'muse-wonder-full-1.0')
  assert.match(wonderfulText, /Wonderful note/)
  assert.doesNotMatch(wonderfulText, /Wonder note/)

  assert.equal(selectModelGuidance(SAMPLE_MODEL_GUIDANCE, 'haiku'), '')
  assert.equal(stripModelMarkers('::: {.opus}\nhello\n:::'), 'hello')
})

test('loadModelGuidance reads sibling model-guidance.md and returns empty string when absent', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-guidance-load-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const lane = path.join(root, 'base', 'claude')
  fs.mkdirSync(lane, { recursive: true })

  assert.equal(loadModelGuidance({ agentConfigDir: lane, model: 'opus' }), '')

  fs.writeFileSync(path.join(lane, 'model-guidance.md'), SAMPLE_MODEL_GUIDANCE)
  assert.match(loadModelGuidance({ agentConfigDir: lane, model: 'opus' }), /Effort check/)
  assert.equal(loadModelGuidance({ agentConfigDir: lane, model: 'haiku' }), '')
})

test('claude harness injects matched model guidance via --append-system-prompt on fresh and resume', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-guidance-claude-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const lane = path.join(root, 'app', 'claude')
  fs.mkdirSync(lane, { recursive: true })
  fs.writeFileSync(path.join(lane, 'model-guidance.md'), SAMPLE_MODEL_GUIDANCE)

  const fresh = buildClaudeCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: root,
    model: 'claude-opus-5-5',
    env: { TLDA_AGENT_CONFIG_DIR: lane },
  })
  assert.match(fresh, /--append-system-prompt '### Effort check/)

  const resumed = buildClaudeCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: root,
    model: 'claude-opus-5-5',
    resumeId: '11111111-1111-1111-1111-111111111111',
    env: { TLDA_AGENT_CONFIG_DIR: lane },
  })
  assert.match(resumed, /--resume '11111111-1111-1111-1111-111111111111'/)
  assert.match(resumed, /--append-system-prompt '### Effort check/)

  const unmatched = buildClaudeCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: root,
    model: 'haiku',
    env: { TLDA_AGENT_CONFIG_DIR: lane },
  })
  assert.doesNotMatch(unmatched, /--append-system-prompt/)
})

test('codex harness merges matched model guidance into developer_instructions on fresh and resume', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-guidance-codex-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const lane = path.join(root, 'app', 'codex')
  fs.mkdirSync(lane, { recursive: true })
  fs.writeFileSync(path.join(lane, 'model-guidance.md'), SAMPLE_MODEL_GUIDANCE)

  const fresh = buildCodexCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: root,
    model: 'gpt-6.2-astra',
    env: { TLDA_AGENT_CONFIG_DIR: lane },
    developerInstructions: 'Existing steering line.',
  })
  assert.match(fresh, /-c 'developer_instructions="Existing steering line\.\\n\\n### Effort check/)

  const resumed = buildCodexCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: root,
    model: 'gpt-6.2-astra',
    resumeId: '01a1cd4c-ba72-7751-a9fe-b8b4e65d2209',
    env: { TLDA_AGENT_CONFIG_DIR: lane },
  })
  assert.match(resumed, /resume '01a1cd4c-ba72-7751-a9fe-b8b4e65d2209'/)
  assert.match(resumed, /-c 'developer_instructions="### Effort check/)

  const unmatched = buildCodexCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: root,
    model: 'gpt-6-luna',
    env: { TLDA_AGENT_CONFIG_DIR: lane },
  })
  assert.doesNotMatch(unmatched, /developer_instructions=/)
})

test('agy harness appends matched model guidance even when lane AGENTS.md matches global AGENTS.md', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-guidance-agy-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const lane = path.join(root, 'base', 'agy')
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true })
  fs.mkdirSync(lane, { recursive: true })

  const shared = '# Base guidance\nAlways verify.\n'
  fs.writeFileSync(path.join(home, '.gemini', 'AGENTS.md'), shared)
  fs.writeFileSync(path.join(lane, 'AGENTS.md'), shared)
  fs.writeFileSync(path.join(lane, 'model-guidance.md'), SAMPLE_MODEL_GUIDANCE)

  const bundle = prepareAgyFleetBundle({
    localAgentId: 'agy-model-test',
    agentConfigDir: lane,
    model: 'gemini-4-neon',
    env: { HOME: home, TMPDIR: root },
  })
  const bundledAgents = fs.readFileSync(path.join(bundle.bundleDir, 'AGENTS.md'), 'utf8')
  assert.match(bundledAgents, /Gemini note/)
  assert.match(bundledAgents, /Neon specifics/)
  assert.doesNotMatch(bundledAgents, /Base guidance/)

  // When model has no matched blocks and lane AGENTS.md equals global, AGENTS.md is omitted.
  const emptyBundle = prepareAgyFleetBundle({
    localAgentId: 'agy-model-test',
    agentConfigDir: lane,
    model: 'haiku',
    env: { HOME: home, TMPDIR: root },
  })
  assert.equal(fs.existsSync(path.join(emptyBundle.bundleDir, 'AGENTS.md')), false)
})

test('muse harness materializes AGENTS.md with matched model guidance and keeps symlink when empty', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-guidance-muse-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const lane = path.join(root, 'class', 'muse')
  fs.mkdirSync(lane, { recursive: true })
  const laneAgents = path.join(lane, 'AGENTS.md')
  fs.writeFileSync(laneAgents, '# Class guidance\nBe crisp.\n')
  fs.writeFileSync(path.join(lane, 'model-guidance.md'), SAMPLE_MODEL_GUIDANCE)

  const materialized = prepareMuseFleetConfig({
    fleetId: 'fleet:muse-1',
    localAgentId: 'muse-model-test-1',
    tmuxSession: 'fleet-muse-1',
    model: 'muse-wonder-full-1.0',
    env: { HOME: root, TMPDIR: root, META_API_KEY: 'test-key', TLDA_AGENT_CONFIG_DIR: lane },
  })
  const materializedAgents = path.join(materialized.XDG_CONFIG_HOME, 'muse', 'AGENTS.md')
  assert.equal(fs.lstatSync(materializedAgents).isSymbolicLink(), false)
  const content = fs.readFileSync(materializedAgents, 'utf8')
  assert.match(content, /Class guidance/)
  assert.match(content, /Wonderful note/)
  assert.doesNotMatch(content, /Wonder note/)

  const symlinked = prepareMuseFleetConfig({
    fleetId: 'fleet:muse-2',
    localAgentId: 'muse-model-test-2',
    tmuxSession: 'fleet-muse-2',
    model: 'muse-spark-1.3-contributor',
    env: { HOME: root, TMPDIR: root, META_API_KEY: 'test-key', TLDA_AGENT_CONFIG_DIR: lane },
  })
  const symlinkedAgents = path.join(symlinked.XDG_CONFIG_HOME, 'muse', 'AGENTS.md')
  assert.equal(fs.lstatSync(symlinkedAgents).isSymbolicLink(), true)
  assert.equal(fs.readlinkSync(symlinkedAgents), laneAgents)
})
