import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import postcss from 'postcss'
import { scheduleTimeLabel, timerCountdownLabel } from '../src/fleet/activity-render.mjs'
import { agentNickClass, agentNickColor } from '../src/fleet/agent-palette.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const themesCss = readFileSync(join(ROOT, 'src', 'themes.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const fleetChatCss = readFileSync(join(ROOT, 'src', 'shapes', 'fleet-chat.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const fleetInboxCss = readFileSync(join(ROOT, 'src', 'shapes', 'fleet-inbox.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const fleetNotifCss = readFileSync(join(ROOT, 'src', 'shapes', 'fleet-notifications.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

function parseBlock(css, selectorMatch) {
  const vars = {}
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const matched = selectors.split(',').some(sel => selectorMatch(sel.trim()))
    if (!matched) continue
    for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
      vars[name] = value.trim()
    }
  }
  return vars
}

function rgb(hex) {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? [...h].map(c => c + c).join('') : h
  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16))
}

function luminance([r, g, b]) {
  const lin = c => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrast(a, b) {
  const [hi, lo] = [luminance(rgb(a)), luminance(rgb(b))].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

function ruleBody(css, selectorRegex) {
  const matches = []
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectorRegex.test(selectors.trim())) matches.push(body)
  }
  return matches.join('\n')
}

const baseOneLight = parseBlock(themesCss, s => s === 'body')
const oneDark = { ...baseOneLight, ...parseBlock(themesCss, s => s === ':where(html[data-theme="dark"]) body') }
const fogLight = { ...baseOneLight, ...parseBlock(themesCss, s => s === 'body.fog-light-mode') }
const fogDark = { ...oneDark, ...parseBlock(themesCss, s => s === 'body.fog-dark-mode') }
const warmLight = { ...baseOneLight, ...parseBlock(themesCss, s => s === 'body.warm-light-mode') }
const warmDark = { ...oneDark, ...parseBlock(themesCss, s => s === 'body.warm-dark-mode') }
const powerLight = { ...baseOneLight, ...parseBlock(themesCss, s => s === 'body.power-light-mode') }
const powerDark = { ...oneDark, ...parseBlock(themesCss, s => s === 'body.power-dark-mode') }

const ALL_SCHEMES = {
  'One Light': baseOneLight,
  'One Dark': oneDark,
  'Fog Light': fogLight,
  'Fog Dark': fogDark,
  'Warm Light': warmLight,
  'Warm Dark': warmDark,
  'Power Light': powerLight,
  'Power Dark': powerDark,
}

test('all 8 theme schemes have distinct canvas backgrounds and One Light stays non-white', () => {
  const canvases = Object.entries(ALL_SCHEMES).map(([name, vars]) => [name, vars['--tlda-canvas-background']?.toLowerCase()])
  const seen = new Map()
  for (const [name, canvas] of canvases) {
    assert.ok(canvas && /^#[0-9a-f]{3,6}$/.test(canvas), `${name} has hex --tlda-canvas-background`)
    assert.ok(!seen.has(canvas), `${name} canvas ${canvas} collides with ${seen.get(canvas)}`)
    seen.set(canvas, name)
  }
  assert.notEqual(baseOneLight['--tlda-canvas-background'].toLowerCase(), fogLight['--tlda-canvas-background'].toLowerCase())
  assert.notEqual(baseOneLight['--tlda-canvas-background'].toLowerCase(), '#ffffff')
  assert.notEqual(baseOneLight['--tlda-canvas-background'].toLowerCase(), '#fff')
})

test('protected palettes (Fog Light, Fog Dark, One Dark) keep their core values intact', () => {
  assert.equal(fogLight['--tlda-canvas-background'], '#d2dfe3')
  assert.equal(fogLight['--surface'], '#e8eef0')
  assert.equal(fogLight['--accent'], '#1a7888')
  assert.equal(fogLight['--nick-human'], '#9370db')

  assert.equal(fogDark['--tlda-canvas-background'], '#1a2024')
  assert.equal(fogDark['--surface'], '#222a2e')
  assert.equal(fogDark['--accent'], '#60b8a8')
  assert.equal(fogDark['--nick-human'], '#9370db')

  assert.equal(oneDark['--tlda-canvas-background'], '#0f0f1a')
  assert.equal(oneDark['--surface'], '#161625')
  assert.equal(oneDark['--text'], '#a8a8c0')
  assert.equal(oneDark['--accent'], '#9370db')
})

function hslSaturation(hex) {
  const [r, g, b] = rgb(hex).map(v => v / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  if (d === 0) return 0
  const l = (max + min) / 2
  return d / (1 - Math.abs(2 * l - 1))
}

test('Warm Light and Warm Dark carry unmistakable lilac accents with AA contrast and accented pill hover', () => {
  for (const [label, palette, minSat] of [
    ['Warm Light', warmLight, 0.45],
    ['Warm Dark', warmDark, 0.70],
  ]) {
    const accent = palette['--accent']
    const [r, g, b] = rgb(accent)
    assert.ok(b > g && r > g, `${label} --accent (${accent}) should be lilac (r,b > g)`)
    assert.ok(hslSaturation(accent) >= minSat, `${label} --accent (${accent}) saturation ${hslSaturation(accent).toFixed(2)} >= ${minSat}`)
    assert.ok(contrast(accent, palette['--tlda-canvas-background']) >= 4.5, `${label} --accent on canvas >= 4.5:1`)
    assert.ok(contrast(accent, palette['--surface']) >= 4.5, `${label} --accent on surface >= 4.5:1`)
    assert.equal(palette['--purple'], accent)
    assert.equal(palette['--pill-icon-color-hover'], accent)
  }
  const nickHumanRule = ruleBody(fleetChatCss, /^\.fleet-chat-shape \.nick-human$/)
  assert.match(nickHumanRule, /color:\s*var\(--nick-human,\s*var\(--accent\)\)/)
  assert.match(fleetInboxCss, /:is\(body\.warm-light-mode,\s*body\.warm-dark-mode\)\s*:is\(\.fleet-inbox-unread-total,\s*\.fleet-inbox-thread-badge\)/)
  assert.match(fleetChatCss, /:is\(body\.warm-light-mode,\s*body\.warm-dark-mode\)\s*\.fleet-chat-shape \.chat-line\.from-user/)
})

function mixHex(fgHex, bgHex, alpha) {
  const fg = rgb(fgHex)
  const bg = rgb(bgHex)
  const blended = fg.map((v, i) => Math.round(v * alpha + bg[i] * (1 - alpha)))
  return '#' + blended.map(v => v.toString(16).padStart(2, '0')).join('')
}

test('all 8 schemes meet legible contrast for body text, bright text, and secondary content tones', () => {
  const dimAlpha = Number(baseOneLight['--content-tone-dim'])
  const mutedAlpha = Number(baseOneLight['--content-tone-muted'])
  for (const [name, palette] of Object.entries(ALL_SCHEMES)) {
    const canvas = palette['--tlda-canvas-background']
    const surface = palette['--surface']
    assert.ok(contrast(palette['--text-bright'], canvas) >= 7.0, `${name} --text-bright on canvas >= 7:1`)
    assert.ok(contrast(palette['--text'], canvas) >= 4.5, `${name} --text on canvas >= 4.5:1`)
    assert.ok(contrast(palette['--text'], surface) >= 4.5, `${name} --text on surface >= 4.5:1`)
    assert.ok(contrast(palette['--text-muted'], canvas) >= 3.0, `${name} --text-muted on canvas >= 3:1`)
    assert.ok(
      contrast(mixHex(palette['--text-muted'], canvas, dimAlpha), canvas) >= 3.2,
      `${name} --text-muted @ --content-tone-dim (${dimAlpha}) on canvas >= 3.2:1`,
    )
    assert.ok(
      contrast(mixHex(palette['--text'], canvas, mutedAlpha), canvas) >= 3.5,
      `${name} --text @ --content-tone-muted (${mutedAlpha}) on canvas >= 3.5:1`,
    )
  }
})

test('Power Company Light is an intense stark B&W + high-alpha electric lime & shocking pink mirror of Power Dark', () => {
  // Power Dark untouched
  assert.equal(powerDark['--tlda-canvas-background'], '#000000')
  assert.equal(powerDark['--text-bright'], '#ffffff')
  assert.equal(powerDark['--accent'], '#00ff00')
  assert.equal(powerDark['--green'], '#00ff00')

  // Power Light: pure stark white canvas & surface, pure jet black ink, sharp dark borders
  assert.equal(powerLight['--tlda-canvas-background'], '#ffffff')
  assert.equal(powerLight['--surface'], '#ffffff')
  assert.equal(powerLight['--text-bright'], '#000000')
  assert.equal(powerLight['--text'], '#000000')
  const isNeutral = (hex) => {
    const [r, g, b] = rgb(hex)
    return r === g && g === b
  }
  assert.ok(isNeutral(powerLight['--text-muted']), `Power Light --text-muted (${powerLight['--text-muted']}) must be stark neutral charcoal`)
  assert.ok(isNeutral(powerLight['--border-base']), `Power Light --border-base (${powerLight['--border-base']}) must be stark neutral near-black`)
  assert.ok(contrast(powerLight['--border-base'], '#ffffff') >= 14.0, 'Power Light borders are crisp high-contrast black, not subtle grey')
  const [ar, ag, ab] = rgb(powerLight['--accent'])
  assert.ok(ag > ar && ag > ab && ar === 0 && ab === 0, `Power Light --accent (${powerLight['--accent']}) is electric lime-green`)
  assert.equal(powerLight['--green'], powerLight['--accent'])
  assert.equal(powerLight['--pill-icon-color-hover'], '#ff0099')
  assert.ok(contrast(powerLight['--accent'], '#ffffff') >= 4.5, 'Power Light --accent meets WCAG AA on #ffffff')

  // Tuned electric lime & shocking hot-pink fills in chat, inbox, and toolbar with stark white tool cards (no third-color tint)
  assert.match(fleetChatCss, /body\.power-light-mode\s+\.fleet-chat-shape\s+\.chat-line\.from-user\s*\{[^}]*rgba\(118,\s*255,\s*3,\s*0\.18\)/)
  assert.match(fleetChatCss, /body\.power-light-mode\s+\.fleet-chat-shape\s+\.chat-line:not\(\.from-user\):not\(\.chat-thinking\)\s*\{[^}]*rgba\(255,\s*0,\s*153,\s*0\.10\)/)
  assert.match(fleetChatCss, /body\.power-light-mode\s+\.fleet-chat-shape\s+\.tool-run-card\s*\{[^}]*background:\s*#ffffff/)
  assert.match(fleetInboxCss, /body\.power-light-mode\s+\.fleet-inbox-thread\.unread\s*\{[^}]*rgba\(255,\s*0,\s*153,\s*0\.10\)/)
  assert.match(fleetInboxCss, /body\.power-light-mode\s+:is\(\.fleet-inbox-unread-total,\s*\.fleet-inbox-thread-badge\)\s*\{[^}]*#d40078/)

  const limeFill = mixHex('#76ff03', '#ffffff', 0.18)
  const pinkFill = mixHex('#ff0099', '#ffffff', 0.10)
  assert.ok(contrast('#000000', limeFill) >= 16.0, 'black ink on 18% electric lime >= 16:1')
  assert.ok(contrast('#006600', limeFill) >= 6.0, 'human nick on 18% electric lime >= 6:1')
  assert.ok(contrast('#000000', pinkFill) >= 16.0, 'black ink on 10% shocking pink >= 16:1')
  assert.ok(contrast('#ffffff', '#d40078') >= 4.5, 'white ink on solid shocking-pink badge >= 4.5:1')
  assert.ok(contrast('#000000', '#76ff03') >= 14.0, 'black ink on solid electric-lime pill >= 14:1')
})

test('3-tier Focus salience leaves non-HUD toolbars/pills untouched while quieting chat activity and live tickers', () => {
  // themes.css must NEVER define body.ui-faint or body[data-focus] overrides that alter
  // non-HUD toolbar, dormant/rest chrome, border, or text tokens.
  assert.doesNotMatch(themesCss, /ui-faint/)
  assert.doesNotMatch(themesCss, /data-focus/)
  assert.equal(Number(baseOneLight['--ui-tone-dormant']), 0.2)
  assert.equal(Number(baseOneLight['--ui-tone-rest']), 0.55)
  assert.equal(baseOneLight['--toolbar-ink'], undefined)
  assert.equal(baseOneLight['--toolbar-bg'], undefined)
  assert.equal(baseOneLight['--chrome-rest'], undefined)

  // Non-HUD toolbars, pills & live audio controls stay at pre-restyling state, decoupled from Focus.
  const playbackCss = readFileSync(join(ROOT, 'src', 'pills', 'PlaybackPill.css'), 'utf8')
  const liveAudioCss = readFileSync(join(ROOT, 'src', 'livekit', 'LiveRoomAudio.css'), 'utf8')
  const tldrawChromeCss = readFileSync(join(ROOT, 'src', 'tldrawChrome.css'), 'utf8')
  assert.doesNotMatch(playbackCss, /ui-faint|data-focus/)
  assert.doesNotMatch(liveAudioCss, /ui-faint|data-focus/)
  assert.doesNotMatch(tldrawChromeCss, /ui-faint|data-focus|--toolbar-ink|--toolbar-bg/)
  assert.match(tldrawChromeCss, /\.tlui-layout__bottom\s*\{[^}]*--tl-color-text-1:\s*rgba\(0,\s*0,\s*0,\s*0\.15\)/)
  assert.match(tldrawChromeCss, /\.tl-theme__dark\s+\.tlui-layout__bottom\s*\{[^}]*--tl-color-text-1:\s*rgba\(255,\s*255,\s*255,\s*0\.15\)/)
  assert.match(tldrawChromeCss, /@media\s*\(pointer:\s*coarse\)[\s\S]*--tl-color-text-1:\s*rgba\(0,\s*0,\s*0,\s*0\.25\)/)

  // Live ticker label helpers: Everything ticks per-second; narrower Focus tiers hold calm static text until elapsed.
  const now = 1_700_000_000_000
  assert.equal(scheduleTimeLabel(now + 45_000, { quiet: false, nowMs: now }), 'in 45s')
  assert.equal(scheduleTimeLabel(now + 45_000, { quiet: true, nowMs: now }), 'scheduled')
  assert.equal(scheduleTimeLabel(now + 44_000, { quiet: true, nowMs: now }), 'scheduled')
  assert.equal(scheduleTimeLabel(now - 1000, { quiet: true, nowMs: now }), 'fired')

  assert.equal(timerCountdownLabel(now + 75_000, { quiet: false, nowMs: now }), '1:15')
  assert.equal(timerCountdownLabel(now + 75_000, { quiet: true, nowMs: now }), 'scheduled')
  assert.equal(timerCountdownLabel(now - 1000, { quiet: true, nowMs: now }), '0s')

  // CSS rules silence live tickers/motion and step visual salience across tiers.
  assert.doesNotMatch(fleetChatCss, /body\.ui-faint/)
  assert.match(fleetChatCss, /body:is\(\[data-focus="discussion-thinking"\],\s*\[data-focus="discussion"\]\)\s+\.chat-thinking\s+\.thinking-elapsed\s*\{[^}]*display:\s*none/)
  assert.match(fleetChatCss, /body:is\(\[data-focus="discussion-thinking"\],\s*\[data-focus="discussion"\]\)\s+\.fleet-chat-shape\s+\.waiting-elapsed\s*\{[^}]*display:\s*none/)
  assert.match(fleetChatCss, /body:is\(\[data-focus="discussion-thinking"\],\s*\[data-focus="discussion"\]\)\s+\.chip-opening\s*\{[^}]*animation:\s*none/)
  assert.match(fleetChatCss, /body:is\(\[data-focus="discussion-thinking"\],\s*\[data-focus="discussion"\]\)\s+\.fleet-agents-shape\s+\.fleet-agents-spawn-spinner\s*\{[^}]*animation:\s*none/)
  // A mixed card must not multiply the two independent levels.
  assert.doesNotMatch(fleetChatCss, /\.chat-activity-card\s*\{[^}]*\bopacity:/)
  assert.match(fleetChatCss, /\.activity-header,[^{]*\.activity-text-block,[^{]*\.activity-reasoning-block[^{]*\{[^}]*opacity: var\(--fleet-reasoning-alpha/)
  assert.match(fleetChatCss, /\.tool-run-card,[^{]*\.chat-thinking,[^{]*\.chat-timer-countdown[^{]*\{[^}]*opacity: var\(--fleet-tool-alpha/)
  assert.match(ruleBody(fleetChatCss, /^\.fleet-chat-shape \.chat-activity-card \.activity-badge$/), /var\(--fleet-tool-alpha/)
  assert.match(ruleBody(fleetChatCss, /^\.fleet-chat-shape \.chat-activity-card \.chat-line$/), /opacity: 1/)
  // Receded chat activity must not brighten on hover or focus-within.
  assert.doesNotMatch(fleetChatCss, /body\[data-focus="[^"]+"\][^{]*:hover/)
  assert.doesNotMatch(fleetChatCss, /body\[data-focus="[^"]+"\][^{]*:focus-within/)
})

test('passing over chat text leaves messages, activity, references and status at rest', () => {
  const changes = []
  // Test the whole transcript, including new row types. A control may react
  // when pointed at directly and a preview can open beside a stable link.
  const chat = /\.(?:fleet-chat-|chat-|activity-|tool-|agent-nick|ref-chip|lifecycle-card|build-result-)/
  const sharedSearch = /\.fleet-search-(?:result\b|doc-result|group-more)/
  const panelControl = /\.fleet-(?:composer-|terminal-|filter-|go-bottom|unread-rail-(?:btn|row|header))/
  const icon = /\.(?:drag-handle|code-block-copy|amend-arrow|md-expand-close|bullet-card-go|suggestion-chip-x):hover/
  postcss.parse(fleetChatCss).walkRules(rule => {
    for (const selector of rule.selectors) {
      if (!/:hover|:focus-within/.test(selector)) continue
      if (!chat.test(selector) && !sharedSearch.test(selector)) continue
      if (selector.startsWith('.fleet-search-results ')) continue
      if (panelControl.test(selector) || icon.test(selector)) continue
      if (/\.(?:ref-chip-preview|tool-ref-preview|fleet-btn-group)$/.test(selector)) continue
      changes.push(selector)
    }
  })
  assert.deepEqual(changes, [])
})

test('Agents uses the status level once while chat filter choices keep the conversation level', () => {
  const directory = parseBlock(fleetChatCss, s => s === '.fleet-shape.fleet-agents-shape')
  const shared = parseBlock(fleetChatCss, s => s === '.fleet-agents-shape')
  assert.equal(directory['--fleet-directory-alpha'], 'var(--fleet-tool-alpha, 1)')
  assert.equal(shared['--fleet-directory-alpha'], 'var(--fleet-content-alpha, 1)')
  assert.match(ruleBody(fleetChatCss, /^\.fleet-agents-shape \.fleet-agents-body$/), /opacity: var\(--fleet-directory-alpha\)/)
  assert.doesNotMatch(ruleBody(fleetChatCss, /^\.fleet-agents-shape \.fleet-agents-(row(\.dimmed)?|col-(name|model|seen|task)|detail-label-chip)($|,)/), /\bopacity:/)
})

test('Focus dims the Inbox list without dimming an open thread or its composer', () => {
  assert.match(ruleBody(fleetInboxCss, /^\.fleet-inbox-list$/), /opacity: var\(--fleet-tool-alpha/)
  assert.doesNotMatch(ruleBody(fleetInboxCss, /^\.fleet-inbox-(shape|conv|conv-panel)$/), /--fleet-tool-alpha/)
})

test('agent names use the same theme color in chat and the directory', () => {
  const hues = ['blue', 'purple', 'orange', 'cyan', 'nick-pink', 'yellow']
  for (const [slot, hue] of hues.entries()) {
    const id = String(slot)
    const nick = agentNickClass(id)
    const ink = agentNickColor(id)
    assert.equal(ink, `var(--agent-ink-${slot})`)
    assert.ok(ruleBody(fleetChatCss, new RegExp('^\\.fleet-shape \\.' + nick + '$')).includes('color: ' + ink))
    for (const theme of Object.values(ALL_SCHEMES)) {
      assert.equal(theme[`--agent-ink-${slot}`], `var(--${hue})`)
    }
  }
})

test('reading content and tool summary selectors use --content-tone-* rather than --ui-tone-rest/dormant', () => {
  const ambient = ruleBody(fleetChatCss, /^\.fleet-chat-shape \.ambient$/)
  assert.match(ambient, /calc\(var\(--content-tone-muted\) \* var\(--fleet-content-alpha, 1\)\)/,
    'Agent-to-agent messages must stay quieter than discussion as the content slider moves')
  const chatContentSelectors = [
    /^\.fleet-chat-shape \.ambient$/,
    /^\.fleet-chat-shape \.tool-bash-summary$/,
    /^\.fleet-chat-shape \.tool-duration,\s*\.fleet-chat-shape \.tool-waiting-badge$/,
    /^\.fleet-chat-shape \.tool-detail$/,
    /^\.fleet-chat-shape \.chat-activity-card \.activity-count$/,
    /^\.fleet-chat-shape \.edit-diff-path$/,
    /^\.fleet-chat-shape \.tool-subagent-meta$/,
  ]
  for (const sel of chatContentSelectors) {
    const body = ruleBody(fleetChatCss, sel)
    assert.ok(body, `expected rule matching ${sel}`)
    assert.match(body, /var\(--content-tone-(dim|muted|subtle)\)/, `${sel} should use --content-tone-*`)
    assert.doesNotMatch(body, /var\(--ui-tone-(rest|dormant)\)/, `${sel} must not use --ui-tone-rest/dormant`)
  }

  for (const sel of [/^\.fleet-inbox-thread-time$/, /^\.fleet-inbox-thread-preview$/, /^\.fleet-inbox-detail-meta$/]) {
    const body = ruleBody(fleetInboxCss, sel)
    assert.ok(body, `expected rule matching ${sel}`)
    assert.match(body, /var\(--content-tone-(muted|subtle)\)/, `${sel} should use --content-tone-*`)
    assert.doesNotMatch(body, /var\(--ui-tone-(rest|dormant)\)/, `${sel} must not use --ui-tone-rest/dormant`)
  }

  const notifBody = ruleBody(fleetNotifCss, /^\.fleet-notification-body$/)
  assert.match(notifBody, /var\(--content-tone-muted\)/)
  assert.doesNotMatch(notifBody, /var\(--ui-tone-rest\)/)

  const focusCapture = ruleBody(fleetInboxCss, /\.fleet-inbox-note-capture:focus-visible/)
  assert.match(focusCapture, /var\(--ui-tone-full\)/)
})
