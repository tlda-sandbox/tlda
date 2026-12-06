// Run after `npx vite build` with: node --import tsx --test tests/read-image-preview.browser.mjs
// Real-app Chromium verification of inline Read image thumbnails, bounded multi-image
// strip height, click-to-inspect lightbox, and plain non-image Read rows.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const actor = { id: 'fleet:reader', name: 'reader', human: true }
const worker = { id: 'fleet:img-worker', name: 'img-worker', harness: 'claude' }

// Build a real, crisp solid-color PNG of arbitrary dimensions (e.g. 800x600)
// so Chromium measures realistic image aspect-ratio scaling and max-height bounds.
function makeSolidPng(width, height, [r, g, b, a = 255]) {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
    return Buffer.concat([len, typeBuf, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const rowSize = 1 + width * 4
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    const off = y * rowSize
    raw[off] = 0
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 4] = r
      raw[off + 2 + x * 4] = g
      raw[off + 3 + x * 4] = b
      raw[off + 4 + x * 4] = a
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const PNG_BY_KEY = {
  'chart-overview.png': makeSolidPng(800, 600, [48, 120, 196]),
  'shot-1.png': makeSolidPng(900, 700, [196, 92, 68]),
  'shot-2.png': makeSolidPng(900, 700, [68, 156, 108]),
  'shot-3.png': makeSolidPng(900, 700, [168, 132, 56]),
  'shot-4.png': makeSolidPng(900, 700, [132, 96, 184]),
}

const makeEvent = (id, type, text, metadata, tsMs) => ({
  id,
  type,
  text,
  metadata,
  from: worker.id,
  recipients: [actor.id],
  timestamp: new Date(tsMs).toISOString(),
})

async function openReadImageScenario(t, { themeClasses = [] } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const context = await browser.newContext({ viewport: { width: 1024, height: 860 } })
  const page = await context.newPage()
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await context.close(); await browser.close(); room.close() })
  page.setDefaultTimeout(10000)

  const origin = 'http://read-img.test'
  const endpoint = { http: origin, ws: 'ws://read-img.test' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const config = { name: 'readimg', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const entry = { name: 'readimg', pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'sample.tex', targets: [{ texBase: 'sample', pages: 1 }] }

  const uploadUrl = name => `${origin}/api/file?path=${encodeURIComponent(`/uploads/${name}`)}`
  const now = Date.now()
  const initialEvents = [
    makeEvent(1, 'chat', 'Checking the chart and four verification screenshots.', {}, now - 60_000),
    // Non-image Read: stays a plain text row with zero thumbnails.
    makeEvent(2, 'activity', 'Read', {
      tool: 'Read',
      arg: '/workspace/src/app.ts',
      correlationId: 'call-code',
      status: 'completed',
      input: { file_path: '/workspace/src/app.ts' },
    }, now - 55_000),
    // Single image Read (started + completed with server-uploaded inline_attachments).
    makeEvent(3, 'activity', 'Read', {
      tool: 'Read',
      arg: '/workspace/figures/chart-overview.png',
      correlationId: 'call-single-img',
      status: 'started',
      input: { file_path: '/workspace/figures/chart-overview.png' },
    }, now - 50_000),
    makeEvent(4, 'activity', 'Read', {
      tool: 'Read',
      arg: '/workspace/figures/chart-overview.png',
      correlationId: 'call-single-img',
      status: 'completed',
      input: { file_path: '/workspace/figures/chart-overview.png' },
      inline_attachments: [{
        type: 'file',
        id: 0,
        name: 'chart-overview.png',
        path: '/workspace/figures/chart-overview.png',
        url: uploadUrl('chart-overview.png'),
        mimeType: 'image/png',
        size: PNG_BY_KEY['chart-overview.png'].length,
      }],
    }, now - 49_500),
    // Separate Bash call so the next 4 screenshot reads start a distinct strip.
    makeEvent(5, 'activity', 'Bash', {
      tool: 'Bash',
      arg: 'echo checking screenshots',
      correlationId: 'call-bash',
      status: 'completed',
      input: { command: 'echo checking screenshots' },
      result: { line: 'checking screenshots' },
    }, now - 45_000),
    // 4 consecutive screenshot Reads -> compact multi-image strip.
    ...['shot-1.png', 'shot-2.png', 'shot-3.png', 'shot-4.png'].map((name, idx) =>
      makeEvent(10 + idx, 'activity', 'Read', {
        tool: 'Read',
        arg: `/workspace/screenshots/${name}`,
        correlationId: `call-multi-${idx + 1}`,
        status: 'completed',
        input: { file_path: `/workspace/screenshots/${name}` },
        inline_attachments: [{
          type: 'file',
          id: 0,
          name,
          path: `/workspace/screenshots/${name}`,
          url: uploadUrl(name),
          mimeType: 'image/png',
          size: PNG_BY_KEY[name].length,
        }],
      }, now - 40_000 + idx * 500),
    ),
  ]

  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-readimg') {
      room.handleSocketConnect({ sessionId: 'readimg', socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage('readimg', String(d)))
      ws.onClose(() => room.handleSocketClose('readimg'))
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
        if (msg.type === 'subscribe-filter' && JSON.stringify(msg.filter).includes('img-worker')) {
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
    const path = url.pathname.replace('/docs/readimg/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/readimg') return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { readimg: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') {
      return route.fulfill({ json: { source: { format: 'latex', root: 'sample.tex' }, document: { format: 'pdf' }, view: { kind: 'svg-pages' }, pages: [{ file: 'sample.svg', width: 620, height: 860 }] } })
    }
    if (path === '/sample.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [actor, worker] } })
    if (path === '/api/file') {
      const requested = url.searchParams.get('path') || ''
      const baseName = requested.split('/').pop()
      const body = PNG_BY_KEY[baseName]
      if (body) return route.fulfill({ status: 200, contentType: 'image/png', body })
      return route.fulfill({ status: 404 })
    }
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-readimg')
    localStorage.setItem('fleet-hud-expanded', '1')
  })

  await page.goto(origin + '/?project=readimg&pw=1&name=reader')
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)

  if (themeClasses.length) {
    await page.evaluate((classes) => {
      document.body.classList.remove('dark-mode', 'warm-light-mode', 'warm-dark-mode', 'power-light-mode', 'power-dark-mode', 'ui-faint')
      for (const cls of classes) document.body.classList.add(cls)
    }, themeClasses)
  }

  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    editor.setCamera({ x: 0, y: 0, z: 1 })
    editor.createShape({
      id: 'shape:readimg',
      type: 'fleet-chat',
      x: 40,
      y: 80,
      props: {
        w: 640,
        h: 640,
        deviceId: 'device-readimg',
        userId: 'fleet:reader',
        filter: [[['from', 'img-worker']]],
      },
    })
    editor.bringToFront(['shape:readimg'])
    editor.centerOnPoint({ x: 360, y: 400 })
  })

  const log = page.locator('[data-shape-id="shape:readimg"]:visible .fleet-chat-log').first()
  await log.locator('.tool-read-images img.chat-image').first().waitFor({ state: 'visible' })
  // Wait for all 5 inline Read images in the visible log to finish decoding cleanly.
  const deadline = Date.now() + 8000
  let imgState = []
  while (Date.now() < deadline) {
    imgState = await log.evaluate((scroller) =>
      [...scroller.querySelectorAll('.tool-read-images img.chat-image')].map(img => ({
        src: img.getAttribute('src'),
        complete: img.complete,
        w: img.naturalWidth,
        h: img.naturalHeight,
      })),
    )
    if (imgState.length === 5 && imgState.every(s => s.complete && s.w > 0 && s.h > 0)) break
    await page.waitForTimeout(100)
  }
  assert.equal(imgState.length, 5, `expected 5 Read images, got: ${JSON.stringify(imgState)}`)
  assert.ok(imgState.every(s => s.complete && s.w > 0 && s.h > 0), `all Read images must decode: ${JSON.stringify(imgState)}`)
  await page.waitForTimeout(100)
  return { page, log }
}

for (const { label, themeClasses } of [
  { label: 'Warm Dark', themeClasses: ['warm-dark-mode'] },
  { label: 'Light', themeClasses: [] },
]) {
  test(`${label}: Read image thumbnails stay compact, load from /api/file, and open full-size lightbox on click`, async (t) => {
    const { page, log } = await openReadImageScenario(t, { themeClasses })

    const audit = await log.evaluate((scroller) => {
      const strips = [...scroller.querySelectorAll('.tool-read-images')]
      const single = strips[0]
      const multi = strips[1]
      const singleImg = single?.querySelector('img.chat-image.tool-read-image')
      const singleRect = singleImg?.getBoundingClientRect()
      const multiRect = multi?.getBoundingClientRect()
      const multiImgs = [...(multi?.querySelectorAll('img.chat-image.tool-read-image') || [])]
      const multiCaptions = [...(multi?.querySelectorAll('.tool-read-image-caption') || [])].map(el => el.textContent)
      const toolLines = [...scroller.querySelectorAll('.tool-line')].map(el => ({
        name: el.getAttribute('data-tool-name'),
        arg: el.getAttribute('data-tool-arg'),
        text: el.textContent?.trim(),
      }))
      return {
        stripCount: strips.length,
        singleCount: single?.getAttribute('data-read-image-count'),
        singleCaptions: single?.querySelectorAll('.tool-read-image-caption').length || 0,
        singleImgRect: singleRect ? { w: singleRect.width, h: singleRect.height } : null,
        singleImgNatural: singleImg ? { w: singleImg.naturalWidth, h: singleImg.naturalHeight } : null,
        singleCursor: singleImg ? getComputedStyle(singleImg).cursor : null,
        multiCount: multi?.getAttribute('data-read-image-count'),
        multiRect: multiRect ? { w: multiRect.width, h: multiRect.height } : null,
        multiImgHeights: multiImgs.map(img => img.getBoundingClientRect().height),
        multiCaptions,
        toolLines,
      }
    })

    assert.equal(audit.stripCount, 2, 'non-image Read has no strip; single + 4-image reads each have one strip')
    assert.equal(audit.singleCount, '1')
    assert.equal(audit.singleCaptions, 0, 'single Read image has no redundant caption')
    assert.deepEqual(audit.singleImgNatural, { w: 800, h: 600 })
    assert.ok(audit.singleImgRect.h > 40 && audit.singleImgRect.h <= 152, `single thumbnail height bounded (got ${audit.singleImgRect.h})`)
    assert.ok(audit.singleImgRect.w > 40 && audit.singleImgRect.w <= 262, `single thumbnail width bounded (got ${audit.singleImgRect.w})`)
    assert.equal(audit.singleCursor, 'zoom-in')

    assert.equal(audit.multiCount, '4')
    assert.deepEqual(audit.multiCaptions, ['shot-1.png', 'shot-2.png', 'shot-3.png', 'shot-4.png'])
    assert.ok(audit.multiImgHeights.every(h => h > 40 && h <= 152), `all 4 thumbnails bounded: ${JSON.stringify(audit.multiImgHeights)}`)
    assert.ok(audit.multiRect.h < 420, `4-image strip stays compact instead of a wall (got ${audit.multiRect.h}px)`)

    // Clicking the single thumbnail opens the existing full-size lightbox overlay
    // and clicking the lightbox dismisses it cleanly.
    await log.locator('.tool-read-images img.chat-image').first().evaluate(el => el.click())
    const lightbox = page.locator('.chat-lightbox')
    await lightbox.waitFor({ state: 'visible' })
    const lbImgSrc = await lightbox.locator('img').getAttribute('src')
    assert.match(lbImgSrc || '', /\/api\/file\?path=.*chart-overview\.png/)
    await lightbox.evaluate(el => el.click())
    await lightbox.waitFor({ state: 'detached' })
  })
}
