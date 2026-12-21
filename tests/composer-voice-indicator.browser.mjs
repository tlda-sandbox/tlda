// npm run build && CHROMIUM_PATH="..." node --import tsx --test tests/composer-voice-indicator.browser.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'

async function openIndex(t, viewport, mobile, { indicatorMode = null, insets = null } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  // The stock dead recognition stub leaves chrome sessions stuck in the
  // 'starting voice' health label (honestly read as 'reconnecting' — the old
  // suite's screenshots show the same). One empty interim result models a
  // live session: speaking now, idle mic-live once it goes stale, with the
  // composer left empty throughout.
  await page.addInitScript(() => {
    window.SpeechRecognition = class {
      start() { setTimeout(() => this.onresult?.({ resultIndex: 0, results: [] }), 50) }
      stop() {}
      abort() {}
    }
  })
  await page.addInitScript(() => {
    localStorage.setItem('tlda-theme-family', 'fog')
    localStorage.setItem('tlda-color-scheme', 'dark')
  })
  const origin = 'http://index.test'
  const endpoint = { http: origin, ws: 'ws://index.test' }
  const config = { name: 'fixture', database: endpoint, store: endpoint, pages: 'store', basePath: '/', licenseKey: '' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const html = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>')
  const documents = Object.fromEntries(Array.from({ length: 40 }, (_, i) => {
    const name = 'project-' + i
    return [name, { name, pages: 1, format: 'svg' }]
  }))
  const human = { id: 'fleet:reviewer', name: 'reviewer', friendly_name: 'Reviewer', human: true }
  const agent = { id: 'fleet:cedar', name: 'cedar', friendly_name: 'Cedar', alive: true, dead: false }
  const agents = [human, agent]
  const events = Array.from({ length: 120 }, (_, i) => ({
    id: 1001 + i, type: 'chat', text: 'Index chat message ' + (i + 1),
    from: i % 2 ? human.id : agent.id, recipients: [i % 2 ? agent.id : human.id],
    timestamp: new Date(Date.UTC(2026, 0, 1, 12, i)).toISOString(),
  }))
  const voicePrefs = { 'voice-backend': 'chrome', 'prefs-open-sections': ['appearance', 'voice'] }
  if (indicatorMode) voicePrefs['voice-indicator-mode'] = indicatorMode
  const replies = {
    register: { agent: human }, login: human, 'prefs-get-all': voicePrefs,
    'fleet-search': { results: [{ ...events[0], source: 'fleet' }] },
    'agents-page': { agents, totals: { awake: 2, hibernating: 0, total: 2 } },
  }
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.routeWebSocket('**/*', ws => {
    const url = new URL(ws.url())
    if (url.origin !== endpoint.ws) return ws.close()
    if (url.pathname !== '/ws/fleet') return ws.close()
    ws.onMessage(raw => {
      const msg = JSON.parse(raw)
      if (msg.id) ws.send(JSON.stringify({ id: msg.id, result: replies[msg.type] || {} }))
      if (msg.type === 'subscribe-filter' && JSON.stringify(msg.filter).toLowerCase().includes('cedar')) {
        ws.send(JSON.stringify({ event: 'filter-events', data: { subId: msg.subId, events, hasMore: false } }))
      }
    })
  })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: html })
    if (path === '/docs/manifest.json') return route.fulfill({ json: { documents } })
    if (path === '/api/projects/book-collections') return route.fulfill({ json: { collections: [], errors: [] } })
    if (path === '/api/projects/archived') return route.fulfill({ json: { projects: [] } })
    if (path === '/api/projects') return route.fulfill({ json: { projects: Object.values(documents) } })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents } })
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })
  await page.goto(origin + '/?pw=1&name=Reviewer')
  const chat = page.locator('.index-top-chat .fleet-chat-shape')
  await chat.getByTitle('Edit traffic filter').waitFor()
  if (insets) {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets })
  }
  return { page, chat, errors }
}

async function startRecording(page, chat, mobile) {
  const tap = locator => mobile ? locator.tap() : locator.click()
  await tap(chat.locator('.fleet-chat-input-area textarea'))
  await tap(chat.locator('.fleet-composer-mic-toggle'))
}

const hudDisplay = page => page.evaluate(() => document.getElementById('voice-hud')?.style.display ?? 'missing')
const assertHudHidden = async page => {
  const display = await hudDisplay(page)
  assert.ok(display === 'none' || display === 'missing', `expected #voice-hud hidden, got ${display}`)
}

// Composer close-up including the strip sibling right above the input area.
async function shotComposer(page, chat, path) {
  const box = await chat.locator('.fleet-chat-input-area').boundingBox()
  const vp = page.viewportSize()
  const x = Math.max(0, box.x - 4)
  const y = Math.max(0, box.y - 34)
  await page.screenshot({ path, clip: {
    x, y,
    width: Math.min(box.width + 8, vp.width - x),
    height: Math.min(box.height + 38, vp.height - y),
  } })
}

test('hud mode renders zero composer chrome and hides HUD when stopped', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false, { indicatorMode: 'hud' })
  // Before recording starts, #voice-hud stays hidden (no "off" plaque).
  assert.notEqual(await hudDisplay(page), 'flex')
  await startRecording(page, chat, false)
  await page.locator('#voice-hud').waitFor()
  assert.notEqual(await hudDisplay(page), 'none')
  assert.equal(await chat.locator('.fleet-voice-strip').count(), 0)
  assert.equal(await chat.locator('.fleet-voice-glyph').count(), 0)
  assert.equal(await chat.locator('.fleet-chat-input-area textarea').getAttribute('placeholder'), '')
  // Voice never touches the field's background image in hud mode.
  assert.equal(await chat.locator('.fleet-chat-input-area textarea').evaluate(el => getComputedStyle(el).backgroundImage), 'none')
  assert.equal(await chat.locator('.fleet-chat-input-area textarea').evaluate(el => el.style.backgroundImage), '')
  assert.equal(await chat.locator('.fleet-chat-input-area').evaluate(el => el.style.backgroundImage), '')
  // Stopping dictation hides #voice-hud instead of leaving an "off" plaque.
  await chat.locator('.fleet-composer-mic-toggle').click()
  await page.waitForFunction(() => {
    const el = document.getElementById('voice-hud')
    return !el || el.style.display === 'none'
  })
  assert.deepEqual(errors, [])
})

test('composer mode (the default) idle recording shows mic glyph, meter, glow, and no HUD', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false)
  // Voice off before recording: #voice-hud never paints an "off" plaque.
  assert.notEqual(await hudDisplay(page), 'flex')
  await startRecording(page, chat, false)
  const glyph = chat.locator('.fleet-voice-glyph[data-voice-glyph="mic"]')
  await glyph.waitFor()
  await assertHudHidden(page)
  // The one live mic is the dictation button immediately before Send.
  const hintText = await chat.locator('.fleet-chat-send-hint').first().textContent()
  assert.match(hintText || '', /→/)
  assert.equal(await chat.locator('.fleet-composer-mic-toggle').count(), 1)
  assert.equal(await chat.locator('.fleet-composer-mic-toggle:has(.fleet-voice-glyph) + .fleet-chat-send-hint').count(), 1)
  // 2px bottom-edge meter on the field itself, painted without touching layout.
  // Check computed styles (not only inline) so stylesheet `!important` rules
  // like `[data-shape-type="fleet-chat"] textarea` cannot silently erase it.
  const meter = await chat.locator('.fleet-chat-input-area textarea').evaluate(el => {
    const cs = getComputedStyle(el)
    return {
      image: cs.backgroundImage, size: cs.backgroundSize, position: cs.backgroundPosition,
      inlineImage: el.style.backgroundImage,
    }
  })
  assert.match(meter.inlineImage, /linear-gradient/)
  assert.match(meter.image, /linear-gradient/)
  assert.equal(meter.size, '100% 2px')
  assert.equal(meter.position, '0% 100%')
  assert.equal(await chat.locator('.fleet-chat-input-area').evaluate(el => el.style.backgroundImage), '')
  // Glow ring is painted without adding a second status row above the input area.
  assert.match(await chat.locator('.fleet-chat-input-area textarea').evaluate(el => el.style.boxShadow), /0px 0px 0px 2px/)
  assert.equal(await chat.locator('.fleet-voice-strip').count(), 0)
  assert.notEqual(await chat.locator('.fleet-chat-input-area').evaluate(el => el.previousElementSibling?.className), 'fleet-voice-strip')
  await page.screenshot({ path: '/tmp/composer-voice-desktop-idle.png' })
  await shotComposer(page, chat, '/tmp/composer-voice-desktop-idle-composer.png')
  assert.deepEqual(errors, [])
})

test('speech level flips the glyph to waves and paints computed meter inside [data-shape-type="fleet-chat"]', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false, { indicatorMode: 'composer' })
  // Canvas chat shapes live inside `[data-shape-type="fleet-chat"]`, which
  // applies the themed `--glass-3` background rule in DocumentPanel.css.
  await page.evaluate(() => {
    document.querySelector('.index-top-chat')?.setAttribute('data-shape-type', 'fleet-chat')
  })
  await startRecording(page, chat, false)
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="mic"]').waitFor()
  await page.evaluate(() => window.__voiceIndicatorTest.setInputLevel(0.65))
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="waves"]').waitFor()
  await assertHudHidden(page)
  const computed = await chat.locator('.fleet-chat-input-area textarea').evaluate(el => {
    const cs = getComputedStyle(el)
    return {
      backgroundColor: cs.backgroundColor,
      backgroundImage: cs.backgroundImage,
      backgroundSize: cs.backgroundSize,
      backgroundPosition: cs.backgroundPosition,
    }
  })
  assert.notEqual(computed.backgroundColor, 'rgba(0, 0, 0, 0)', 'themed --glass-3 background-color still applies')
  assert.match(computed.backgroundImage, /linear-gradient/, 'computed meter gradient must survive [data-shape-type="fleet-chat"] CSS')
  assert.equal(computed.backgroundSize, '100% 2px')
  assert.equal(computed.backgroundPosition, '0% 100%')
  await page.screenshot({ path: '/tmp/composer-voice-desktop-waves.png' })
  await shotComposer(page, chat, '/tmp/composer-voice-desktop-waves-composer.png')
  assert.deepEqual(errors, [])
})

test('paused composer shows resumable orange status in the shared footer row (never ghost text)', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false, { indicatorMode: 'composer' })
  const field = chat.locator('.fleet-chat-input-area textarea')
  await startRecording(page, chat, false)
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="mic"]').waitFor()
  const composerTopBefore = await chat.locator('.fleet-chat-input-area').evaluate(el => el.getBoundingClientRect().top)
  await page.evaluate(() => window.__voiceIndicatorTest.setMicPausedForTap(true))
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="paused"]').waitFor()
  // Empty field stays clean — no ghost placeholder text; status renders in the
  // shared footer status row (ThinkingStatus) without shifting the composer.
  assert.equal(await field.getAttribute('placeholder'), '')
  await assertHudHidden(page)
  const strip = chat.locator('.chat-thinking .fleet-voice-strip[data-voice-strip="resume"]')
  await strip.waitFor()
  assert.equal(await strip.textContent(), 'paused — tap to resume')
  const composerTopDuring = await chat.locator('.fleet-chat-input-area').evaluate(el => el.getBoundingClientRect().top)
  assert.ok(Math.abs(composerTopDuring - composerTopBefore) <= 1, 'showing voice status in footer row must not shift composer')
  await page.screenshot({ path: '/tmp/composer-voice-desktop-paused-empty.png' })
  await shotComposer(page, chat, '/tmp/composer-voice-desktop-paused-empty-composer.png')
  // Typing a draft keeps the exact same footer status row (consistent empty/non-empty).
  await field.fill('a half-typed draft')
  assert.equal(await strip.textContent(), 'paused — tap to resume')
  await page.screenshot({ path: '/tmp/composer-voice-desktop-paused-strip.png' })
  await shotComposer(page, chat, '/tmp/composer-voice-desktop-paused-strip-composer.png')
  // Blur before clicking so we verify tapping the footer status resumes
  // without focusing the field (no mobile keyboard).
  await page.evaluate(() => document.activeElement?.blur?.())
  await strip.click()
  await page.waitForFunction(() => !document.querySelector('.fleet-voice-glyph[data-voice-glyph="paused"]')
    && !document.querySelector('.fleet-voice-strip[data-voice-strip="resume"]'))
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BODY')
  // Pausing again: the glyph tap resumes too, leaving focus exactly where
  // it was (never forcing the field, so no mobile keyboard).
  await page.evaluate(() => window.__voiceIndicatorTest.setMicPausedForTap(true))
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="paused"]').waitFor()
  const focused = await page.evaluateHandle(() => document.activeElement)
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="paused"]').click()
  await page.waitForFunction(() => !document.querySelector('.fleet-voice-glyph[data-voice-glyph="paused"]'))
  assert.equal(await page.evaluate(prev => document.activeElement === prev, focused), true)
  assert.deepEqual(errors, [])
})

for (const [device, viewport, insets] of [
  ['phone', { width: 390, height: 844 }, { top: 47, bottom: 34, left: 0, right: 0 }],
  ['desktop', { width: 1280, height: 800 }, null],
]) {
  test(`composer mode on ${device}: idle indicator with no HUD, meter, and glyph`, async t => {
    const mobile = device === 'phone'
    const { page, chat, errors } = await openIndex(t, viewport, mobile, { indicatorMode: 'composer', insets })
    await startRecording(page, chat, mobile)
    await chat.locator('.fleet-voice-glyph[data-voice-glyph="mic"]').waitFor()
    await assertHudHidden(page)
    // No separate status strip row is added above the input area when idle.
    assert.equal(await chat.locator('.fleet-voice-strip').count(), 0)
    await page.screenshot({ path: `/tmp/composer-voice-${device}-idle.png` })
    await shotComposer(page, chat, `/tmp/composer-voice-${device}-idle-composer.png`)
    assert.deepEqual(errors, [])
  })

  test(`composer mode on ${device}: scrolled-off composer falls back to the HUD`, async t => {
    const mobile = device === 'phone'
    const { page, chat, errors } = await openIndex(t, viewport, mobile, { indicatorMode: 'composer', insets })
    await startRecording(page, chat, mobile)
    await chat.locator('.fleet-voice-glyph').waitFor()
    await assertHudHidden(page)
    const chatTop = await chat.locator('.fleet-chat-input-area').evaluate(el => el.getBoundingClientRect().top)
    await page.evaluate(() => {
      document.querySelector('.PickerScreen').scrollTop = document.querySelector('.PickerScreen').scrollHeight
    })
    await page.waitForFunction(() => document.getElementById('voice-hud')?.style.display === 'flex')
    assert.equal(await chat.locator('.fleet-voice-glyph').count(), 0)
    assert.equal(await chat.locator('.fleet-chat-input-area textarea').evaluate(el => el.style.backgroundImage), '')
    await page.screenshot({ path: `/tmp/composer-voice-${device}-fallback.png` })
    await page.evaluate(() => { document.querySelector('.PickerScreen').scrollTop = 0 })
    await chat.locator('.fleet-voice-glyph').waitFor()
    await assertHudHidden(page)
    assert.ok(Math.abs(await chat.locator('.fleet-chat-input-area').evaluate(el => el.getBoundingClientRect().top) - chatTop) <= 1)
    assert.deepEqual(errors, [])
  })
}

test('switching the indicator in Settings repaints live, even idle', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const select = page.getByLabel('Voice indicator', { exact: true })
  await select.waitFor()
  assert.equal(await select.inputValue(), 'composer')
  // Idle (never recorded): flipping the pref takes effect immediately without
  // reserving any extra strip row or showing an idle "off" HUD plaque.
  const composerTopBefore = await chat.locator('.fleet-chat-input-area').evaluate(el => el.getBoundingClientRect().top)
  await select.selectOption('hud')
  assert.equal(await select.inputValue(), 'hud')
  assert.equal(await chat.locator('.fleet-voice-strip').count(), 0)
  assert.notEqual(await hudDisplay(page), 'flex')
  const composerTopAfter = await chat.locator('.fleet-chat-input-area').evaluate(el => el.getBoundingClientRect().top)
  assert.ok(Math.abs(composerTopAfter - composerTopBefore) <= 1)
  await select.selectOption('composer')
  assert.equal(await select.inputValue(), 'composer')
  assert.notEqual(await hudDisplay(page), 'flex')
  assert.deepEqual(errors, [])
})

test('switching the indicator mid-recording hands off between composer and HUD', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false)
  await startRecording(page, chat, false)
  await chat.locator('.fleet-voice-glyph').waitFor()
  await assertHudHidden(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const select = page.getByLabel('Voice indicator', { exact: true })
  await select.waitFor()
  await select.selectOption('hud')
  await page.waitForFunction(() => document.getElementById('voice-hud')?.style.display === 'flex')
  assert.equal(await chat.locator('.fleet-voice-glyph').count(), 0)
  await select.selectOption('composer')
  await chat.locator('.fleet-voice-glyph').waitFor()
  await assertHudHidden(page)
  assert.deepEqual(errors, [])
})
