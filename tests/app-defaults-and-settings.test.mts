import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/fleet/fleet-data.mjs')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const fleetEphemeral = async () => ({})
          export const fleetDurable = async () => ({})
          export const getDeviceId = () => 'dev-current'
        `,
      }
    }
    if (url.endsWith('/src/texsync.ts') || url.endsWith('/src/texsync')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const openInEditor = (...args) => { globalThis.__localOpenCalls.push(args) }
        `,
      }
    }
    return next(url, context)
  },
})

Object.assign(globalThis, { __localOpenCalls: [] as unknown[][] })

const { DEFAULTS, getPref, setPref } = await import('../src/preferences.ts')
const {
  GLOBAL_READABILITY_PROFILE_KEY,
  applyDeviceReadabilityOverride,
  applyGlobalReadabilitySetting,
  readabilityStyleVars,
  removeDeviceReadabilityOverrides,
  resolveReadabilityProfile,
} = await import('../src/readabilityProfile.ts')
const { defaultAgentPanelFilter, isProjectOnlyFilter } = await import('../src/shapes/agent-panel-filter.ts')
const { fleetChatTargetForMode } = await import('../src/shapes/fleet-agent-filter-choices.ts')
const { defaultFleetLayoutChatFilters } = await import('../src/shapes/fleet-layout-seeding.ts')
const { openEditorDraftForFile, openSource, registerBrowserSourceEditor, registerSourceEditorLauncher, visibleSourceEditor } = await import('../src/sourceEditorJump.ts')

test('dead and inert pref keys are removed and collaborator defaults are set', () => {
  for (const deadKey of [
    'fold-thread-lines',
    'fleet-font-size',
    'layout-height-frac',
    'layout-rail-width',
    'layout-chat-width',
    'layout-margin-gap',
    'fleet-chrome-opacity',
    'fleet-content-opacity',
    'hl-zone-enabled',
  ]) {
    assert.equal(deadKey in DEFAULTS, false, `${deadKey} should be removed from DEFAULTS`)
  }
  assert.equal(DEFAULTS['radio-subtitles-enabled'], false)
  assert.equal(DEFAULTS['web-notifications-enabled'], false)
  assert.equal(DEFAULTS['provenance-display-mode'], 'off')
  assert.equal(DEFAULTS['source-click-target'], 'browser')
  assert.equal(DEFAULTS['fleet-agents-default-scope'], 'project')
  assert.equal(DEFAULTS['fleet-chat-default-mode'], 'dm')
  assert.deepEqual(DEFAULTS['prefs-open-sections'], ['appearance'])
})

test('the drawing toolbar leaves panel creation to Shapes and preserves the pen shortcuts', async () => {
  const { getFormatConfig, doubleTapTools } = await import('../src/formatConfig.ts')
  for (const format of ['svg', 'html', 'slides', 'diff']) {
    const config = getFormatConfig(format)
    assert.deepEqual(config.tools.filter(id => id.startsWith('fleet-')), [])
    assert.deepEqual(doubleTapTools(config), ['draw', 'highlight', 'eraser'])
  }
})

test('global readability profile applies across devices and per-device overrides layer on top', () => {
  let profiles: Record<string, Record<string, unknown>> = {}
  // Global font size applies to every device without an override.
  profiles = applyGlobalReadabilitySetting(profiles, 'fontSize', 16, 'mac-1')
  assert.equal(resolveReadabilityProfile(profiles, 'mac-1').fontSize, 16)
  assert.equal(resolveReadabilityProfile(profiles, 'mac-2').fontSize, 16)
  assert.equal(resolveReadabilityProfile(profiles, GLOBAL_READABILITY_PROFILE_KEY).fontSize, 16)

  // Per-device override shadows global only on that device.
  profiles = applyDeviceReadabilityOverride(profiles, 'phone-1', 'fontSize', 18)
  profiles = applyDeviceReadabilityOverride(profiles, 'phone-1', 'focus', 'discussion')
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').fontSize, 18)
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').focus, 'discussion')
  assert.equal(resolveReadabilityProfile(profiles, 'mac-1').fontSize, 16)
  assert.equal(resolveReadabilityProfile(profiles, 'mac-1').focus, 'everything')

  // Updating global from a device that previously overrode fontSize clears that
  // shadowing key on the active device so the edit takes effect immediately.
  profiles = applyGlobalReadabilitySetting(profiles, 'fontSize', 15, 'phone-1')
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').fontSize, 15)
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').focus, 'discussion')
  assert.equal(resolveReadabilityProfile(profiles, 'mac-2').fontSize, 15)

  // Resetting device overrides restores full inheritance from global.
  profiles = removeDeviceReadabilityOverrides(profiles, 'phone-1')
  assert.equal(resolveReadabilityProfile(profiles, 'phone-1').focus, 'everything')
  assert.equal('phone-1' in profiles, false)

  // Unmigrated legacy `faint` profiles resolve cleanly per layer.
  const legacy = {
    default: { faint: true },
    'phone-2': { faint: false },
  } as unknown as Record<string, Record<string, unknown>>
  assert.equal(resolveReadabilityProfile(legacy, 'mac-1').focus, 'discussion-thinking')
  assert.equal(resolveReadabilityProfile(legacy, 'phone-2').focus, 'everything')
})

test('Chrome opacity accepts zero globally and per device without clipping settings above 100%', () => {
  const global = applyGlobalReadabilitySetting({}, 'chromeOpacity', 0, 'a')
  assert.equal(resolveReadabilityProfile(global, 'a').chromeOpacity, 0)
  const bright = applyGlobalReadabilitySetting(global, 'chromeOpacity', 1.5, 'a')
  const local = applyDeviceReadabilityOverride(bright, 'b', 'chromeOpacity', 0)
  assert.equal(resolveReadabilityProfile(local, 'b').chromeOpacity, 0)
  assert.equal(resolveReadabilityProfile(local, 'a').chromeOpacity, 1.5)
})

test('Focus keeps saved foreground opacity and lets a device override just the background', () => {
  assert.equal(resolveReadabilityProfile({}, 'a').contentOpacity, 0.8)
  const profiles = applyGlobalReadabilitySetting({}, 'contentOpacity', 0, 'a')
  const devices = applyDeviceReadabilityOverride(profiles, 'b', 'contentOpacity', 1)
  assert.equal(resolveReadabilityProfile(devices, 'a').contentOpacity, 0)
  assert.equal(resolveReadabilityProfile(devices, 'b').contentOpacity, 1)
  assert.equal(resolveReadabilityProfile(devices, 'b').backgroundOpacity, 0.25)
  const local = applyDeviceReadabilityOverride(devices, 'b', 'backgroundOpacity', 0)
  assert.equal(resolveReadabilityProfile(local, 'b').backgroundOpacity, 0)
  const global = applyGlobalReadabilitySetting(local, 'backgroundOpacity', 0.35, 'b')
  assert.equal(resolveReadabilityProfile(global, 'b').backgroundOpacity, 0.35)
  assert.equal(resolveReadabilityProfile(global, 'b').contentOpacity, 1)
})

test('Focus assigns either the foreground or the background directly to each kind of chat content', () => {
  const original = getPref('readability-profiles')
  try {
    for (const [focus, reasoning, tools] of [
      ['everything', '0.85', '0.85'],
      ['discussion-thinking', '0.85', '0.2'],
      ['discussion', '0.2', '0.2'],
    ] as const) {
      setPref('readability-profiles', { default: { focus, contentOpacity: 0.85, backgroundOpacity: 0.2 } })
      const vars = readabilityStyleVars() as Record<string, string>
      assert.equal(vars['--fleet-content-alpha'], '0.85', focus)
      assert.equal(vars['--fleet-reasoning-alpha'], reasoning, focus)
      assert.equal(vars['--fleet-tool-alpha'], tools, focus)
    }
  } finally {
    setPref('readability-profiles', original)
  }
})

test('Activity text size scales the chat font without changing the base font', () => {
  const original = getPref('readability-profiles')
  try {
    setPref('readability-profiles', { default: { fontSize: 16 } })
    assert.equal(readabilityStyleVars()['--fleet-activity-font'], '16px')
    setPref('readability-profiles', { default: { fontSize: 16, activityTextScale: 1.25 } })
    const vars = readabilityStyleVars() as Record<string, string>
    assert.equal(vars['--fleet-activity-font'], '20px')
    assert.equal(vars['--fleet-base-font'], '16px')
  } finally {
    setPref('readability-profiles', original)
  }
})

test('agents panel defaults to current project when scope is project and all when scope is all', () => {
  const projectFilter = defaultAgentPanelFilter('my-paper', 'project')
  assert.equal(projectFilter.project, 'my-paper')
  assert.equal(isProjectOnlyFilter(projectFilter, 'my-paper'), true)

  const allFilter = defaultAgentPanelFilter('my-paper', 'all')
  assert.equal(allFilter.project, '')
  assert.equal(isProjectOnlyFilter(allFilter, 'my-paper'), false)

  const noProjectFilter = defaultAgentPanelFilter('', 'project')
  assert.equal(noProjectFilter.project, '')
})

test('fleetChatTargetForMode maps all four chat modes accurately', () => {
  assert.deepEqual(fleetChatTargetForMode('dan', 'writer', 'dm'), {
    filter: [[['dm', 'writer']]],
    trafficMode: 'normal',
  })
  assert.deepEqual(fleetChatTargetForMode('dan', 'writer', 'dm-quiet'), {
    filter: [[['dm', 'writer']]],
    trafficMode: 'quiet',
  })
  assert.deepEqual(fleetChatTargetForMode('dan', 'writer', 'dm-chat'), {
    filter: [[['dm', 'writer']]],
    trafficMode: 'chat',
  })
  assert.deepEqual(fleetChatTargetForMode('dan', 'writer', 'agent'), {
    filter: [[['from', 'writer']], [['to', 'writer']]],
    trafficMode: 'normal',
  })
})

test('layout chat seeding prioritizes current-project agents and honors chatMode', () => {
  const agents = [
    { id: 'fleet:dan', friendly_name: 'dan', human: true },
    { id: 'fleet:other', friendly_name: 'other-bot', last_seen: '2026-11-25T10:00:00Z', metadata: { project: 'other-course' } },
    { id: 'fleet:paper-a', friendly_name: 'paper-writer', last_seen: '2026-11-25T09:00:00Z', metadata: { project: 'snmm-paper' } },
    { id: 'fleet:paper-b', friendly_name: 'paper-proof', last_seen: '2026-11-25T08:00:00Z', labels: ['snmm-paper'] },
  ]
  const filters = defaultFleetLayoutChatFilters({
    agents,
    events: [
      { id: 1, type: 'chat', timestamp: '2026-11-25T10:05:00Z', from: 'fleet:dan', recipients: ['fleet:other'] },
    ],
    humanId: 'fleet:dan',
    humanName: 'dan',
    panelCount: 2,
    currentProject: 'snmm-paper',
    chatMode: 'dm',
  })
  assert.deepEqual(filters, [
    [[['dm', 'paper-writer']]],
    [[['dm', 'paper-proof']]],
  ])
})

test('highlight navigation only offers an already visible editor for this paper', () => {
  const jump = { file: 'intro.tex', line: 3, highlightId: 'mark' }
  const calls: unknown[] = []
  let visible = false
  const close = registerBrowserSourceEditor({
    projectName: () => 'paper', onScreen: () => visible, jump: target => calls.push(target),
  })
  try {
    assert.equal(visibleSourceEditor('paper'), null)
    visible = true
    assert.equal(visibleSourceEditor('other'), null)
    visibleSourceEditor('paper')?.jump(jump)
    assert.deepEqual(calls, [jump])
  } finally {
    close()
  }
  assert.equal(visibleSourceEditor('paper'), null)
})

test('Cmd-click with source-click-target browser launches HUD source editor placement when none is open', async () => {
  const localCalls = (globalThis as { __localOpenCalls: unknown[][] }).__localOpenCalls
  localCalls.length = 0
  setPref('source-click-target', 'browser')

  const launched: unknown[] = []
  const unregisterLauncher = registerSourceEditorLauncher('my-paper', target => launched.push(target))
  try {
    await openSource('my-paper', 'chapters/intro.qmd', 42, 3, false)
    assert.deepEqual(launched, [{ file: 'chapters/intro.qmd', line: 42, column: 3 }])
    assert.equal(localCalls.length, 0)

    // Cmd-Shift-click still reaches local editor.
    await openSource('my-paper', 'chapters/intro.qmd', 42, 3, true)
    assert.equal(localCalls.length, 1)

    // When a browser editor is already mounted, jump directly without launching another.
    const jumped: unknown[] = []
    const unregisterEditor = registerBrowserSourceEditor({
      projectName: () => 'my-paper',
      onScreen: () => true,
      jump: target => jumped.push(target),
    })
    try {
      await openSource('my-paper', 'chapters/intro.qmd', 99, undefined, false)
      assert.deepEqual(jumped, [{ file: 'chapters/intro.qmd', line: 99, column: undefined }])
      assert.equal(launched.length, 1)
    } finally {
      unregisterEditor()
    }
  } finally {
    unregisterLauncher()
  }
  assert.equal(getPref('source-click-target'), 'browser')
})

test('openEditorDraftForFile detects dirty, syncing, build-queued, errored, or conflicted open editors on the target file only', () => {
  let state = { file: './main.tex', status: 'synced', conflicted: false, dirty: false, pendingBuild: false }
  const unregister = registerBrowserSourceEditor({
    shapeId: 'shape:ed-guard-test',
    projectName: () => 'paper',
    onScreen: () => true,
    jump: () => {},
    draftState: () => state,
  })
  try {
    assert.equal(openEditorDraftForFile('paper', 'main.tex'), null, 'clean synced editor allows Edits apply')
    assert.equal(openEditorDraftForFile('other-paper', 'main.tex'), null, 'different project is unaffected')
    state = { file: './main.tex', status: 'dirty', conflicted: false, dirty: true, pendingBuild: false }
    assert.equal(openEditorDraftForFile('paper', 'section2.tex'), null, 'different file in same project is unaffected')
    assert.equal(openEditorDraftForFile('paper', 'main.tex')?.dirty, true, 'dirty open editor on same file blocks Edits apply')

    state = { file: 'main.tex', status: 'synced', conflicted: false, dirty: false, pendingBuild: true }
    assert.equal(openEditorDraftForFile('paper', 'main.tex')?.pendingBuild, true, 'build-queued open editor blocks racing Edits apply')

    state = { file: 'main.tex', status: 'dirty', conflicted: true, dirty: true, pendingBuild: false }
    assert.equal(openEditorDraftForFile('paper', 'main.tex')?.conflicted, true)
  } finally {
    unregister()
  }
  assert.equal(openEditorDraftForFile('paper', 'main.tex'), null, 'standalone Edits review (no open editor) passes unblocked')
})
