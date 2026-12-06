// Run after `npx vite build` with: node --import tsx --test tests/schedule-wakeup-timer-ui.browser.mjs
// Real-app Chromium verification of unified ScheduleWakeup timer UI, set+fired
// pairing, collapsible timer loops, and legible light + Warm Dark / Quiet chrome contrast.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const actor = { id: 'fleet:reader', name: 'reader', human: true }
const worker = { id: 'fleet:timer-worker', name: 'timer-worker', harness: 'agy' }

const makeEvent = (id, type, text, metadata, tsMs) => ({
  id,
  type,
  text,
  metadata,
  from: worker.id,
  recipients: [actor.id],
  timestamp: new Date(tsMs).toISOString(),
})

function relativeLuminance([r, g, b]) {
  const ch = [r, g, b].map(v => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}

function contrastRatio(fgRgb, bgRgb) {
  const l1 = relativeLuminance(fgRgb)
  const l2 = relativeLuminance(bgRgb)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function parseRgba(cssColor) {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/.exec(cssColor || '')
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] != null ? Number(m[4]) : 1]
}

function compositeOver(fg, bg) {
  const a = fg[3]
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
  ]
}

async function openTimerScenario(t, { themeClasses = [] } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const context = await browser.newContext({ viewport: { width: 1024, height: 830 } })
  const page = await context.newPage()
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await context.close(); await browser.close(); room.close() })
  page.setDefaultTimeout(10000)

  const origin = 'http://timer-ui.test'
  const endpoint = { http: origin, ws: 'ws://timer-ui.test' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const config = { name: 'timer', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const entry = { name: 'timer', pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'sample.tex', targets: [{ texBase: 'sample', pages: 1 }] }

  const now = Date.now()
  const initialEvents = [
    makeEvent(1, 'chat', 'Starting build monitor.', {}, now - 300_000),
    // Paired set + fired #1
    makeEvent(10, 'activity', 'ScheduleWakeup', {
      tool: 'ScheduleWakeup',
      arg: 'delaySeconds: 120, fireAt: ' + (now - 120_000) + ', reason: Check 02 slides build, timerCondition: any',
      correlationId: 'call-loop-1',
      status: 'completed',
      input: { delaySeconds: 120, fireAt: now - 120_000, reason: 'Check 02 slides build', timerCondition: 'any' },
    }, now - 240_000),
    makeEvent(11, 'activity', 'ScheduleWakeup', {
      tool: 'ScheduleWakeup',
      arg: 'Timer fired: 2m timer — Check 02 slides build',
      correlationId: 'conv/task-11',
      status: 'completed',
      input: { fired: true, label: '2m timer', reason: 'Check 02 slides build' },
    }, now - 119_500),
    makeEvent(12, 'activity', 'Bash', {
      tool: 'Bash',
      arg: 'tlda project status chapter-slides',
      correlationId: 'call-bash-1',
      status: 'completed',
      input: { command: 'tlda project status chapter-slides' },
      result: { line: 'building (job 92450)' },
    }, now - 115_000),
    // Paired set + fired #2
    makeEvent(13, 'activity', 'ScheduleWakeup', {
      tool: 'ScheduleWakeup',
      arg: 'delaySeconds: 90, fireAt: ' + (now - 20_000) + ', reason: Check 02 slides build 92450, timerCondition: any',
      correlationId: 'call-loop-2',
      status: 'completed',
      input: { delaySeconds: 90, fireAt: now - 20_000, reason: 'Check 02 slides build 92450', timerCondition: 'any' },
    }, now - 110_000),
    makeEvent(14, 'activity', 'ScheduleWakeup', {
      tool: 'ScheduleWakeup',
      arg: 'Timer fired: 1m 30s timer — Check 02 slides build 92450',
      correlationId: 'conv/task-14',
      status: 'completed',
      input: { fired: true, label: '1m 30s timer', reason: 'Check 02 slides build 92450' },
    }, now - 19_500),
    makeEvent(15, 'activity', 'Bash', {
      tool: 'Bash',
      arg: 'tlda project status chapter-slides',
      correlationId: 'call-bash-2',
      status: 'completed',
      input: { command: 'tlda project status chapter-slides' },
      result: { line: 'still building' },
    }, now - 15_000),
    // Live waiting timer #3
    makeEvent(16, 'activity', 'ScheduleWakeup', {
      tool: 'ScheduleWakeup',
      arg: 'delaySeconds: 60, fireAt: ' + (now + 50_000) + ', reason: Check QTM Slurm job bi-t8b test output, timerCondition: any',
      correlationId: 'call-loop-3',
      status: 'started',
      input: { delaySeconds: 60, fireAt: now + 50_000, reason: 'Check QTM Slurm job bi-t8b test output', timerCondition: 'any' },
    }, now - 10_000),
  ]

  let fleetSocket = null
  const activeSubIds = new Set()

  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-timer') {
      room.handleSocketConnect({ sessionId: 'timer', socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage('timer', String(d)))
      ws.onClose(() => room.handleSocketClose('timer'))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        if (!msg.id) return
        const responses = {
          login: actor,
          register: { agent: actor },
          'agents-page': { agents: [actor, worker] },
        }
        ws.send(JSON.stringify({ id: msg.id, result: responses[msg.type] || {} }))
        if (msg.type === 'subscribe-filter' && JSON.stringify(msg.filter).includes('timer-worker')) {
          fleetSocket = ws
          activeSubIds.add(msg.subId)
          ws.send(JSON.stringify({ event: 'filter-events', data: { subId: msg.subId, events: initialEvents, hasMore: false } }))
        }
      })
    } else {
      ws.close()
    }
  })

  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname.replace('/docs/timer/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/timer') return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { timer: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') {
      return route.fulfill({ json: { source: { format: 'latex', root: 'sample.tex' }, document: { format: 'pdf' }, view: { kind: 'svg-pages' }, pages: [{ file: 'sample.svg', width: 620, height: 860 }] } })
    }
    if (path === '/sample.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [actor, worker] } })
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-timer')
    localStorage.setItem('fleet-hud-expanded', '1')
  })

  await page.goto(origin + '/?project=timer&pw=1&name=reader')
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)

  if (themeClasses.length) {
    await page.evaluate((classes) => {
      document.body.classList.remove('dark-mode', 'warm-light-mode', 'warm-dark-mode', 'power-light-mode', 'power-dark-mode', 'ui-faint')
      for (const cls of classes) document.body.classList.add(cls)
    }, themeClasses)
  }

  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    editor.setCamera({ ...editor.getCamera(), z: 1 })
    const { x, y } = editor.screenToPage({ x: 40, y: 80 })
    editor.createShape({
      id: 'shape:timer',
      type: 'fleet-chat',
      x,
      y,
      props: {
        w: 620,
        h: 460,
        deviceId: 'device-timer',
        userId: 'fleet:reader',
        filter: [[['from', 'timer-worker']]],
      },
    })
    editor.bringToFront(['shape:timer'])
  })

  const log = page.locator('[data-shape-id="shape:timer"]:visible .fleet-chat-log').first()
  await log.locator('.schedule-loop').waitFor({ state: 'visible' })
  await page.waitForTimeout(200)

  const emitEvent = (ev) => {
    assert.ok(fleetSocket && activeSubIds.size > 0)
    for (const subId of activeSubIds) {
      fleetSocket.send(JSON.stringify({ event: 'filter-event', data: { subId, event: ev } }))
    }
  }

  return { page, log, emitEvent, now }
}

test('Warm Dark + Quiet chrome: unified timer loop collapses 3 paired cycles, persists expansion on live tick, and keeps legible contrast', async (t) => {
  const { page, log, emitEvent, now } = await openTimerScenario(t, { themeClasses: ['warm-dark-mode', 'ui-faint'] })

  // 1. Verify zero raw JSON header dump and clean 3× loop collapse.
  const text = await log.textContent()
  assert.doesNotMatch(text || '', /delaySeconds:|fireAt:|timerCondition:/, 'no raw ScheduleWakeup JSON dump')
  assert.equal(await log.locator('.schedule-loop-count').textContent(), '3×')
  assert.match((await log.locator('.schedule-loop-summary .schedule-time').textContent()) || '', /^in \d+s$/)

  // 2. Measure actual painted computed contrast in Warm Dark + Quiet chrome!
  const styleAudit = await log.evaluate((scroller) => {
    const summary = scroller.querySelector('.schedule-loop-summary')
    const card = scroller.querySelector('.tool-run-card')
    const surface = getComputedStyle(document.body).getPropertyValue('--surface').trim()
    const cardBg = getComputedStyle(card).backgroundColor
    const read = (sel) => {
      const el = summary.querySelector(sel)
      const cs = getComputedStyle(el)
      return { color: cs.color, opacity: Number(cs.opacity), fontWeight: cs.fontWeight }
    }
    return {
      surface,
      cardBg,
      time: read('.schedule-time'),
      reason: read('.schedule-reason'),
      icon: read('.schedule-icon'),
      at: read('.schedule-at'),
    }
  })

  assert.equal(styleAudit.time.fontWeight, '400', 'countdown must use normal weight (400), not bold')
  // Effective background in Warm Dark (#2a2825) + tool-run-card rgba(0,0,0,0.15)
  const baseBg = [0x2a, 0x28, 0x25]
  const cardBgRgba = parseRgba(styleAudit.cardBg)
  const effectiveBg = cardBgRgba ? compositeOver(cardBgRgba, baseBg) : baseBg

  for (const [name, minRatio] of [['time', 4.5], ['reason', 4.5], ['icon', 3.5], ['at', 3.5]]) {
    const item = styleAudit[name]
    const rgba = parseRgba(item.color)
    assert.ok(rgba, `${name} color must parse: ${item.color}`)
    rgba[3] *= item.opacity
    const painted = compositeOver(rgba, effectiveBg)
    const ratio = contrastRatio(painted, effectiveBg)
    assert.ok(ratio >= minRatio, `Warm Dark + Quiet chrome ${name} contrast ${ratio.toFixed(2)} < ${minRatio} (${JSON.stringify(item)})`)
  }

  // 3. Expand the timer loop and confirm all 3 paired timers + 2 Bash checks render
  //    (zero duplicate set+fired rows!) and stay expanded when tick #4 streams in.
  await log.locator('.schedule-loop-toggle').evaluate(el => el.click())
  await log.locator('.schedule-loop-items .tool-line-schedule').first().waitFor({ state: 'visible' })
  assert.equal(await log.locator('.schedule-loop-items .tool-line-schedule').count(), 3, 'set+fired pairs collapsed to 3 timer rows (not 5)')
  assert.equal(await log.locator('.schedule-loop-items .tool-line-bash').count(), 2, '2 intervening Bash status checks preserved')

  emitEvent(makeEvent(17, 'activity', 'ScheduleWakeup', {
    tool: 'ScheduleWakeup',
    arg: 'delaySeconds: 60, reason: Check QTM Slurm job bi-t8b test output',
    correlationId: 'call-loop-4',
    status: 'started',
    input: { delaySeconds: 60, fireAt: now + 110_000, reason: 'Check QTM Slurm job bi-t8b test output', timerCondition: 'any' },
  }, now + 1000))
  await page.waitForFunction(() => document.querySelector('.schedule-loop-count')?.textContent === '4×')
  assert.equal(await log.locator('.schedule-loop-items').isVisible(), true, 'expanded timer loop stays open across live tick arrival')
  assert.equal(await log.locator('.schedule-loop-items .tool-line-schedule').count(), 4)
})

test('Light theme: timer row typography and contrast stay balanced and legible', async (t) => {
  const { log } = await openTimerScenario(t, { themeClasses: ['warm-light-mode'] })

  const styleAudit = await log.evaluate((scroller) => {
    const summary = scroller.querySelector('.schedule-loop-summary')
    const read = (sel) => {
      const el = summary.querySelector(sel)
      const cs = getComputedStyle(el)
      return { color: cs.color, opacity: Number(cs.opacity), fontWeight: cs.fontWeight }
    }
    return {
      time: read('.schedule-time'),
      reason: read('.schedule-reason'),
      icon: read('.schedule-icon'),
      at: read('.schedule-at'),
    }
  })

  assert.equal(styleAudit.time.fontWeight, '400')
  const lightBg = [0xfb, 0xf8, 0xf2]
  for (const [name, minRatio] of [['time', 4.5], ['reason', 4.5], ['icon', 3.5], ['at', 3.5]]) {
    const item = styleAudit[name]
    const rgba = parseRgba(item.color)
    assert.ok(rgba, `${name} color must parse: ${item.color}`)
    rgba[3] *= item.opacity
    const painted = compositeOver(rgba, lightBg)
    const ratio = contrastRatio(painted, lightBg)
    assert.ok(ratio >= minRatio, `Warm Light ${name} contrast ${ratio.toFixed(2)} < ${minRatio} (${JSON.stringify(item)})`)
  }
})
