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

test('hud mode renders zero composer chrome', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false)
  await startRecording(page, chat, false)
  await page.locator('#voice-hud').waitFor()
  assert.notEqual(await hudDisplay(page), 'none')
  assert.equal(await chat.locator('.fleet-voice-strip').count(), 0)
  assert.equal(await chat.locator('.fleet-voice-glyph').count(), 0)
  assert.equal(await chat.locator('.fleet-chat-input-area textarea').getAttribute('placeholder'), '')
  // 'initial': React's own `background` shorthand on the field, which voice
  // never touches in hud mode.
  assert.equal(await chat.locator('.fleet-chat-input-area textarea').evaluate(el => el.style.backgroundImage), 'initial')
  assert.equal(await chat.locator('.fleet-chat-input-area').evaluate(el => el.style.backgroundImage), '')
  assert.deepEqual(errors, [])
})

test('composer mode idle recording shows mic glyph, meter, glow, and no HUD', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false, { indicatorMode: 'composer' })
  await startRecording(page, chat, false)
  const glyph = chat.locator('.fleet-voice-glyph[data-voice-glyph="mic"]')
  await glyph.waitFor()
  assert.equal(await hudDisplay(page), 'none')
  // The glyph sits inside the send hint, ahead of the target.
  const hintText = await chat.locator('.fleet-chat-send-hint').first().textContent()
  assert.match(hintText || '', /→/)
  assert.equal(await chat.locator('.fleet-chat-send-hint .fleet-voice-glyph').count(), 1)
  // 2px bottom-edge meter on the field itself, painted without touching layout.
  const meter = await chat.locator('.fleet-chat-input-area textarea').evaluate(el => ({
    image: el.style.backgroundImage, size: el.style.backgroundSize, position: el.style.backgroundPosition,
  }))
  assert.match(meter.image, /linear-gradient/)
  assert.equal(meter.size, '100% 2px')
  assert.equal(meter.position, 'left bottom')
  assert.equal(await chat.locator('.fleet-chat-input-area').evaluate(el => el.style.backgroundImage), '')
  // Glow ring and reserved-but-idle strip, a sibling right above the input
  // area so the input box keeps its exact internal geometry.
  assert.match(await chat.locator('.fleet-chat-input-area textarea').evaluate(el => el.style.boxShadow), /0px 0px 0px 2px/)
  assert.equal(await chat.locator('.fleet-voice-strip[data-voice-strip="idle"]').count(), 1)
  assert.equal(await chat.locator('.fleet-chat-input-area').evaluate(el => el.previousElementSibling?.className), 'fleet-voice-strip')
  await page.screenshot({ path: '/tmp/composer-voice-desktop-idle.png' })
  await shotComposer(page, chat, '/tmp/composer-voice-desktop-idle-composer.png')
  assert.deepEqual(errors, [])
})

test('speech level flips the glyph to waves', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false, { indicatorMode: 'composer' })
  await startRecording(page, chat, false)
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="mic"]').waitFor()
  await page.evaluate(() => window.__voiceIndicatorTest.setInputLevel(0.5))
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="waves"]').waitFor()
  assert.equal(await hudDisplay(page), 'none')
  await page.screenshot({ path: '/tmp/composer-voice-desktop-waves.png' })
  await shotComposer(page, chat, '/tmp/composer-voice-desktop-waves-composer.png')
  assert.deepEqual(errors, [])
})

test('paused composer shows ghost when empty and a resumable strip when not', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false, { indicatorMode: 'composer' })
  const field = chat.locator('.fleet-chat-input-area textarea')
  await startRecording(page, chat, false)
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="mic"]').waitFor()
  await page.evaluate(() => window.__voiceIndicatorTest.setMicPausedForTap(true))
  await chat.locator('.fleet-voice-glyph[data-voice-glyph="paused"]').waitFor()
  assert.equal(await field.getAttribute('placeholder'), 'paused — tap to resume')
  assert.match(await field.getAttribute('class') || '', /voice-ghost-paused/)
  assert.equal(await hudDisplay(page), 'none')
  await page.screenshot({ path: '/tmp/composer-voice-desktop-paused-ghost.png' })
  await shotComposer(page, chat, '/tmp/composer-voice-desktop-paused-ghost-composer.png')
  // A draft hides ghost text, so the same status becomes the strip line.
  await field.fill('a half-typed draft')
  const strip = chat.locator('.fleet-voice-strip[data-voice-strip="resume"]')
  await strip.waitFor()
  assert.equal(await strip.textContent(), 'paused — tap to resume')
  await page.screenshot({ path: '/tmp/composer-voice-desktop-paused-strip.png' })
  await shotComposer(page, chat, '/tmp/composer-voice-desktop-paused-strip-composer.png')
  // Tapping the strip resumes without focusing the field (no keyboard). The
  // resume proof is the paused chrome clearing synchronously: what the mic
  // settles into afterwards belongs to the async capture path the unit suite
  // covers with a real paused mic.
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
    assert.equal(await hudDisplay(page), 'none')
    // The reserved strip stays one compact line, never dead vertical space.
    const stripHeight = await chat.locator('.fleet-voice-strip').evaluate(el => el.getBoundingClientRect().height)
    assert.ok(stripHeight >= 10 && stripHeight <= 20, `strip height ${stripHeight}px is one compact line`)
    await page.screenshot({ path: `/tmp/composer-voice-${device}-idle.png` })
    await shotComposer(page, chat, `/tmp/composer-voice-${device}-idle-composer.png`)
    assert.deepEqual(errors, [])
  })

  test(`composer mode on ${device}: scrolled-off composer falls back to the HUD`, async t => {
    const mobile = device === 'phone'
    const { page, chat, errors } = await openIndex(t, viewport, mobile, { indicatorMode: 'composer', insets })
    await startRecording(page, chat, mobile)
    await chat.locator('.fleet-voice-glyph').waitFor()
    assert.equal(await hudDisplay(page), 'none')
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
    assert.equal(await hudDisplay(page), 'none')
    assert.ok(Math.abs(await chat.locator('.fleet-chat-input-area').evaluate(el => el.getBoundingClientRect().top) - chatTop) <= 1)
    assert.deepEqual(errors, [])
  })
}

test('switching the indicator in Settings repaints live, even idle', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const select = page.getByLabel('Voice indicator', { exact: true })
  await select.waitFor()
  // Idle (never recorded): the watchdog cannot fire, so a flip here proves
  // the subscribePref path repaints immediately. Idle HUD chrome is
  // mode-independent and stays exactly as it was.
  const hudBefore = await hudDisplay(page)
  await select.selectOption('composer')
  await chat.locator('.fleet-voice-strip[data-voice-strip="idle"]').waitFor()
  assert.equal(await hudDisplay(page), hudBefore)
  await select.selectOption('hud')
  await page.waitForFunction(() => !document.querySelector('.index-top-chat .fleet-voice-strip'))
  assert.deepEqual(errors, [])
})

test('switching the indicator mid-recording hands off between HUD and composer', async t => {
  const { page, chat, errors } = await openIndex(t, { width: 1280, height: 800 }, false)
  await startRecording(page, chat, false)
  await page.locator('#voice-hud').waitFor()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const select = page.getByLabel('Voice indicator', { exact: true })
  await select.waitFor()
  await select.selectOption('composer')
  await chat.locator('.fleet-voice-glyph').waitFor()
  assert.equal(await hudDisplay(page), 'none')
  await select.selectOption('hud')
  await page.waitForFunction(() => document.getElementById('voice-hud')?.style.display === 'flex')
  assert.equal(await chat.locator('.fleet-voice-glyph').count(), 0)
  assert.deepEqual(errors, [])
})
