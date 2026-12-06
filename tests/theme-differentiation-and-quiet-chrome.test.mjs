import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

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
const quietChrome = parseBlock(themesCss, s => s === 'body.ui-faint')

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

test('Warm Light and Warm Dark carry unmistakable lilac accents with AA contrast, warm toolbars, and accented pill hover', () => {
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
    assert.ok(palette['--toolbar-bg']?.startsWith('rgba('), `${label} has warm tinted --toolbar-bg`)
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

test('Quiet chrome (body.ui-faint) lowers chrome tones only and never alters reading ink or content tones', () => {
  for (const forbidden of ['--text-dim', '--text', '--text-bright', '--text-muted', '--content-tone-dim', '--content-tone-muted', '--content-tone-subtle']) {
    assert.equal(quietChrome[forbidden], undefined, `body.ui-faint must not mutate ${forbidden}`)
  }
  assert.ok(Number(quietChrome['--ui-tone-dormant']) < Number(baseOneLight['--ui-tone-dormant']))
  assert.ok(Number(quietChrome['--ui-tone-rest']) < Number(baseOneLight['--ui-tone-rest']))
  assert.ok(quietChrome['--border']?.includes('color-mix('))
  assert.ok(quietChrome['--input-border']?.includes('color-mix('))
  assert.ok(quietChrome['--toolbar-bg']?.includes('color-mix('))
})

test('reading content and tool summary selectors use --content-tone-* rather than --ui-tone-rest/dormant', () => {
  const chatContentSelectors = [
    /^\.fleet-chat-shape \.ambient$/,
    /^\.fleet-chat-shape \.tool-bash-summary$/,
    /^\.fleet-chat-shape \.tool-duration,\s*\.fleet-chat-shape \.tool-waiting-badge$/,
    /^\.fleet-chat-shape \.tool-detail$/,
    /^\.fleet-chat-shape \.chat-activity-card \.activity-badge$/,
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

  for (const sel of [/^\.fleet-inbox-thread-time$/, /^\.fleet-inbox-thread-preview$/, /^\.fleet-inbox-detail-copy$/]) {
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
