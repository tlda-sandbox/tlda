import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { paperDocumentKey } from '../shared/paper-feedback.mjs'
import { createClassroomBackend } from '../server/classroom-app.mjs'

test('paper identity includes project, full revision and ordered roots', () => {
  const paper = { project: 'example', revision: 'a'.repeat(40), targets: [{ texBase: 'main' }, { texBase: 'appendix' }] }
  const key = paperDocumentKey(paper)
  for (const change of [{ project: 'other' }, { revision: 'a'.repeat(39) + 'b' },
    { targets: paper.targets.slice(0, 1) }, { targets: [...paper.targets].reverse() }, { targets: [{ texBase: 'main+appendix' }] }]) {
    assert.notEqual(key, paperDocumentKey({ ...paper, ...change }))
  }
  assert.throws(() => paperDocumentKey({ ...paper, revision: 'abcdef0' }))
})

const manifestPath = process.env.TLDA_TEST_PAPER_MANIFEST
test('notebook passkeys, live ink, playback and write revocation on an installed paper', {
  skip: !manifestPath && 'Requires an installed paper manifest via TLDA_TEST_PAPER_MANIFEST',
}, async t => {
  const { chromium } = await import('playwright')
  const { createServer } = await import('vite')
  const { renderPublishedShell } = await import('../server/lib/publish-copy.mjs')
  const root = mkdtempSync(join(tmpdir(), 'paper-room-'))
  const source = dirname(manifestPath)
  const config = JSON.parse(readFileSync(join(source, 'app.html'), 'utf8').match(/window\.__TLDA_CONFIG__=(.*?)<\/script>/s)[1])
  const [[project, { sourceRevision, targets }]] = Object.entries(JSON.parse(readFileSync(manifestPath)).documents)
  const doc = paperDocumentKey({ project, revision: sourceRevision, targets })
  let backend
  async function serve(ownerId, port = 0) {
    const papers = [{ manifestPath, ownerId }]
    if (process.env.TLDA_TEST_SECOND_PAPER) papers.push({ manifestPath: process.env.TLDA_TEST_SECOND_PAPER, ownerId })
    backend = createClassroomBackend({ database: join(root, 'paper.db'), filesRoot: root, papers })
    await new Promise(resolve => backend.server.listen(port, '127.0.0.1', resolve))
  }
  await serve('unassigned')
  const port = backend.server.address().port
  const target = 'http://127.0.0.1:' + port
  t.after(async () => { await backend.close(); rmSync(root, { recursive: true, force: true }) })
  globalThis.__dirname = process.cwd()
  const vite = await createServer({
    configLoader: 'runner', cacheDir: 'node_modules/.vite-paper-room', publicDir: source,
    server: { host: '127.0.0.1', port: 0, watch: null, hmr: false,
      proxy: { '/api': { target, changeOrigin: false }, '/sync': { target, ws: true, changeOrigin: false } } },
    plugins: [{ name: 'installed-paper', configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url !== '/app.html') return next()
        const shell = await server.transformIndexHtml('/classroom.html', readFileSync('./classroom.html', 'utf8'))
        res.setHeader('Content-Type', 'text/html')
        res.end(renderPublishedShell(shell, config))
      })
    } }],
  })
  await vite.listen()
  t.after(() => vite.close())
  const origin = 'http://localhost:' + vite.httpServer.address().port
  config.store.http = origin
  config.basePath = '/'
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
  t.after(() => browser.close())
  const errors = []
  const button = (p, name) => p.getByRole('button', { name, exact: true }).first()
  const chip = p => p.locator('.paper-account .classroom-account-chip')
  async function open(name) {
    const p = await browser.newPage({ viewport: { width: 1280, height: 850 } })
    p.setDefaultTimeout(9000)
    p.on('pageerror', e => errors.push(e.message.slice(0, 150)))
    p.on('response', r => {
      if (r.status() >= 400 && r.url().includes('/recording-draft/')) errors.push([name, r.status(), r.url()])
    })
    const cdp = await p.context().newCDPSession(p)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true,
    } })
    await p.goto(origin + '/app.html', { waitUntil: 'domcontentloaded', timeout: 140000 })
    await p.waitForFunction(() => document.documentElement.dataset.paperReady === 'true', null, { timeout: 45000 })
    await p.locator('.bookLayersBadge').waitFor()
    const lean = await p.locator('.paper-lean-toggle').first().boundingBox()
    const layers = await p.locator('.bookLayersBadge').boundingBox()
    if (lean) assert.ok(lean.y + lean.height <= layers.y, 'the layers menu clears Paper ⇄ Lean')
    if (name) {
      await chip(p).click()
      await p.locator('input[name=name]').fill(name)
      await button(p, 'Sign up with passkey').click()
      await button(p, name).waitFor()
    }
    await p.mouse.move(500, 400)
    await p.waitForFunction(() => {
      const account = getComputedStyle(document.querySelector('.paper-account .classroom-account-chip'))
      const layers = getComputedStyle(document.querySelector('.bookLayersBadge'))
      return account.opacity === layers.opacity && account.fontSize === layers.fontSize &&
        account.borderWidth === '0px' && account.boxShadow === 'none'
    })
    return p
  }
  const owner = await open('Owner')
  const contents = button(owner, 'Open table of contents')
  const [toggle, name, panel] = await Promise.all([contents.boundingBox(), chip(owner).boundingBox(), owner.locator('.doc-panel').boundingBox()])
  assert.equal(name.y + name.height / 2, toggle.y + toggle.height / 2)
  assert.ok(Math.abs(name.x + name.width / 2 - panel.x - panel.width / 2) < 1)
  await contents.click()
  await owner.locator('.doc-panel-open').waitFor()
  await chip(owner).waitFor({ state: 'hidden' })
  await owner.mouse.click(500, 400)
  await chip(owner).waitFor()
  const account = async p => p.evaluate(async doc => (await fetch('/api/projects/' + doc + '/access')).json(), doc)
  const first = await account(owner)
  assert.ok(first.id)
  assert.equal(first.write, false)
  await backend.close()
  await serve(first.id, port)
  await owner.reload()
  await button(owner, 'Owner').waitFor()
  const writer = await open('Writer')
  assert.equal((await account(writer)).write, false)
  await chip(writer).click()
  await button(writer, 'Sign out').click()
  await button(writer, 'Sign in').click()
  await button(writer, 'Sign in with passkey').click()
  await button(writer, 'Writer').waitFor()
  const reader = await open()
  await chip(owner).click()
  const grant = owner.getByRole('checkbox', { name: /Writer/ })
  await writer.locator('.bookLayersBadge').click()
  assert.equal(await button(writer, 'Room').isDisabled(), true)
  await grant.click()
  await button(writer, 'Room').click()
  await button(writer, 'Start AV sticky').waitFor()
  assert.equal((await account(writer)).write, true)
  if (process.env.TLDA_TEST_SECOND_PAPER) {
    const [[project, paper]] = Object.entries(JSON.parse(readFileSync(process.env.TLDA_TEST_SECOND_PAPER)).documents)
    const other = paperDocumentKey({ project, revision: paper.sourceRevision, targets: paper.targets })
    const otherAccess = await writer.evaluate(async key => (await fetch('/api/projects/' + key + '/access')).json(), other)
    assert.equal(otherAccess.id, (await account(writer)).id)
    assert.equal(otherAccess.write, false)
  }
  const post = (p, path, body) => p.evaluate(async ({ doc, path, body }) => (await fetch('/api/projects/' + doc + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).status, { doc, path, body })
  assert.equal(await post(writer, '/writers', { id: first.id, write: false }), 403)
  assert.equal(await post(reader, '/recording', {}), 403)
  assert.equal(await post(reader, '/annotations/place', {}), 403)
  assert.equal(await post(writer, '/feedback', {}), 404)
  await writer.keyboard.press('d')
  await writer.waitForTimeout(300)
  await writer.locator('.studentAnnotationOverlay[data-capturing="true"][data-tool="draw"]').waitFor()
  async function stroke(x, y = 420) {
    await writer.mouse.move(x, y)
    await writer.mouse.down()
    await writer.mouse.move(x + 88, y + 56, { steps: 8 })
    await writer.mouse.up()
  }
  await stroke(390)
  await reader.locator('.studentAnnotationOverlay [data-shape-type="draw"]').first().waitFor()
  await writer.locator('.bookLayersBadge').click()
  await button(writer, 'Mine').click()
  await stroke(290)
  const privateInk = '.classroom-reader > .tl-container [data-shape-type="draw"]'
  await writer.locator(privateInk).first().waitFor()
  async function scrollTogether() {
    await writer.mouse.move(500, 240)
    await writer.evaluate(selector => {
      const marks = [selector, '.studentAnnotationOverlay [data-shape-type="draw"]', '.svg-page-content svg']
        .map(s => document.querySelector(s))
      const positions = () => marks.map(el => el.getBoundingClientRect().top)
      const start = positions()
      const frames = window.scrollFrames = []
      requestAnimationFrame(function sample() {
        frames.push(positions().map((y, i) => y - start[i]))
        if (window.scrollFrames === frames) requestAnimationFrame(sample)
      })
    }, privateInk)
    for (const dy of [10, -10]) for (let i = 0; i < 20; i++) await writer.mouse.wheel(0, dy)
    await writer.waitForTimeout(250)
    const frames = await writer.evaluate(() => {
      const frames = window.scrollFrames
      delete window.scrollFrames
      return frames
    })
    assert.ok(frames.some(([y]) => y < -100), 'the wheel moved the paper')
    const drift = frames.filter(ys => Math.max(...ys) - Math.min(...ys) > 0.5)
    console.log('scroll frames', frames.length, 'separated', drift.length)
    assert.deepEqual(drift.slice(0, 3), [])
  }
  await scrollTogether()
  await writer.locator('.bookLayersBadge').click()
  await button(writer, 'Room').click()
  await scrollTogether()
  await button(writer, 'Start AV sticky').click()
  await button(writer, 'Pause').waitFor()
  await stroke(600)
  await writer.waitForTimeout(800)
  await button(writer, 'Wrap').click()
  await button(reader, 'Play').click()
  await reader.waitForFunction(() => document.querySelector('.tlda-av-sticky audio')?.currentTime > 0.12)
  const mic = await button(writer, 'Start AV sticky').boundingBox()
  await writer.mouse.move(mic.x + 10, mic.y + 10)
  await writer.mouse.down()
  await writer.mouse.move(mic.x - 30, mic.y + 10, { steps: 6 })
  await writer.locator('.voice-action-slider [title="voice note"]').waitFor()
  await writer.mouse.up()
  await button(writer, 'Start voice note').click()
  await button(writer, 'Pause').waitFor()
  await writer.waitForTimeout(700)
  await button(writer, 'Save voice note').click()
  await reader.locator('.tlda-av-sticky audio').nth(1).waitFor({ state: 'attached' })
  await writer.locator('.tlda-av-sticky audio').nth(1).waitFor({ state: 'attached' })
  await reader.locator('.tlda-av-sticky').nth(1).getByRole('button', { name: 'Play', exact: true }).click()
  await reader.waitForFunction(() => document.querySelectorAll('.tlda-av-sticky audio')[1]?.currentTime > 0.12)
  assert.equal(await grant.isChecked(), true)
  await grant.click()
  await writer.locator('.bookLayersBadgeLabel', { hasText: 'Mine' }).waitFor()
  assert.equal((await account(writer)).write, false)
  await writer.locator('.bookLayersBadge').click()
  assert.equal(await button(writer, 'Room').isDisabled(), true)
  assert.equal(await post(writer, '/recording', {}), 403)
  assert.equal(await post(writer, '/annotations/place', {}), 403)
  await button(writer, 'Mine').click()
  const uploads = []
  writer.on('request', r => {
    if (r.method() === 'POST' && r.url().includes('/recording')) uploads.push(r.url())
  })
  const mine = writer.locator('.classroom-reader > .tl-container .tlda-av-sticky')
  await button(writer, 'Start voice note').click()
  await button(writer, 'Pause').waitFor()
  await writer.waitForTimeout(700)
  await button(writer, 'Save voice note').click()
  await mine.first().waitFor()
  await writer.mouse.move(mic.x + 10, mic.y + 10)
  await writer.mouse.down()
  await writer.mouse.move(mic.x - 30, mic.y + 10, { steps: 6 })
  await writer.locator('.voice-action-slider [title="AV sticky"]').waitFor()
  await writer.mouse.up()
  await button(writer, 'Start AV sticky').click()
  await button(writer, 'Pause').waitFor()
  await writer.keyboard.press('Shift+d')
  await writer.locator('.studentAnnotationOverlay[data-tool="highlight"]').waitFor()
  await stroke(420, 620)
  const highlighter = '[data-shape-type="highlight"]:not(.tl-shape-background)'
  await writer.locator('.classroom-reader > .tl-container ' + highlighter).waitFor()
  await writer.waitForTimeout(700)
  await button(writer, 'Wrap').click()
  await mine.nth(1).waitFor()
  await writer.waitForTimeout(700)
  await writer.reload({ waitUntil: 'domcontentloaded' })
  await mine.nth(1).waitFor()
  // The two audio-only notes occupy the same spot on their respective layers.
  await writer.locator('.bookLayersBadge').click()
  await writer.getByRole('checkbox', { name: 'Show Room' }).uncheck()
  await writer.locator('.bookLayersBadge').click()
  for (const take of await mine.all()) {
    await take.getByRole('button', { name: 'Play', exact: true }).click()
    await writer.waitForFunction(el => el.querySelector('audio')?.currentTime > 0.1, await take.elementHandle())
  }
  assert.deepEqual(uploads, [])
  assert.equal(await reader.locator('.tlda-av-sticky').count(), 2)
  await grant.click()
  await writer.locator('.bookLayersBadge').click()
  await writer.waitForFunction(() => !document.querySelector('.bookLayersOptionName').disabled)
  await writer.locator('.bookLayersBadge').click()
  const av = mine.filter({ has: writer.locator(highlighter) })
  const ink = av.locator('.tlda-av-sticky-ink')
  const passage = '.paper-sticky-passage svg'
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  await ink.click({ position: { x: 7, y: 7 } })
  assert.equal(await av.locator(passage).count(), 0)
  assert.equal(await av.getByRole('button', { name: 'Show in paper' }).count(), 0)
  const start = await ink.boundingBox()
  await writer.mouse.move(start.x + 12, start.y + 12)
  await writer.mouse.down()
  await writer.mouse.move(start.x - 190, start.y - 120, { steps: 12 })
  await writer.mouse.up()
  await av.locator(passage).waitFor()
  await av.locator(highlighter).waitFor()
  assert.equal(await av.locator('.tl-shape-background[data-shape-type="highlight"]').isVisible(), false)
  await writer.waitForFunction(({ el, x }) => el.getBoundingClientRect().x < x - 150,
    { el: await ink.elementHandle(), x: start.x })
  const moved = await ink.boundingBox()
  const original = await writer.locator('[data-shape-type="svg-page"] .svg-page-content svg').first().boundingBox()
  const underlay = await av.locator(passage).boundingBox()
  for (const axis of ['x', 'y']) {
    const drift = underlay[axis] - original[axis] - (moved[axis] - start[axis])
    assert.ok(Math.abs(drift) < 1, `Moved paper differs by ${drift}px along ${axis}`)
  }
  async function visitPassage(page, sticky) {
    const svg = page.locator('[data-shape-type="svg-page"] .svg-page-content svg').first()
    const before = await svg.boundingBox()
    const audio = await sticky.locator('audio').elementHandle()
    await sticky.getByRole('button', { name: 'Play', exact: true }).click()
    await page.waitForFunction(el => !el.paused && el.currentTime > 0, audio)
    const at = await audio.evaluate(el => el.currentTime)
    await sticky.getByRole('button', { name: 'Show in paper' }).click()
    await page.waitForFunction(({ el, at }) => el.isConnected && el.currentTime > at + 0.08, { el: audio, at })
    const el = await svg.elementHandle()
    await page.waitForFunction(({ el, x, y }) => {
      const box = el.getBoundingClientRect()
      return Math.abs(box.x + x - innerWidth / 2) < 1 && Math.abs(box.y + y - innerHeight / 2) < 1
    }, { el, x: start.x + start.width / 2 - original.x, y: start.y + start.height / 2 - original.y })
    await page.locator('.jump-controls [aria-label="Back"]').click()
    await page.waitForFunction(({ el, before }) => {
      const box = el.getBoundingClientRect()
      return Math.abs(box.x - before.x) < 1 && Math.abs(box.y - before.y) < 1 && Math.abs(box.width - before.width) < 1
    }, { el, before })
  }
  await visitPassage(writer, av)
  await writer.keyboard.press(modifier + '+z')
  await av.locator(passage).waitFor({ state: 'detached' })
  await writer.keyboard.press(modifier + '+Shift+z')
  await av.locator(passage).waitFor()
  await writer.locator('.bookLayersBadge', { hasText: 'Move 1' }).click()
  const placed = writer.waitForResponse(r => r.url().endsWith('/place'))
  await button(writer, 'Room').click()
  const response = await placed
  assert.equal(response.status(), 200, await response.text())
  const { idMap } = await response.json()
  const [id] = Object.values(idMap)
  const received = reader.locator('[data-shape-id="' + id + '"] .tlda-av-sticky')
  await received.waitFor()
  await received.locator(passage).waitFor()
  await received.locator(highlighter).waitFor()
  assert.equal(await mine.count(), 1)
  await visitPassage(reader, received)
  // Playback mounts its own copy of the recorded stroke inside the sticky.
  const visibleRoomInk = reader.locator('.studentAnnotationOverlay [data-shape-type="draw"]')
  assert.equal(await visibleRoomInk.evaluateAll(nodes => nodes.filter(el => !el.closest('.tlda-av-sticky')).length), 1)
  const { getRoomRecords } = await import('../server/lib/sync-rooms.mjs')
  assert.equal((await getRoomRecords('doc-' + doc, 'draw')).length, 1)
  await chip(owner).click()
  await owner.bringToFront()
  await owner.setViewportSize({ width: 1760, height: 860 })
  const leanToggle = owner.locator('.paper-lean-toggle').first()
  const hasLean = await leanToggle.count()
  if (hasLean && await leanToggle.evaluate(el => el.classList.contains('hidden'))) await leanToggle.click()
  const rail = owner.locator('.tl-shape[data-shape-id^="shape:paper-lean-handle-"]').first()
  if (hasLean) await rail.waitFor()
  for (const [tool, name, x] of [['d', 'draw', 500], ['Shift+d', 'highlight', 740]]) {
    await owner.keyboard.press(tool)
    await owner.locator('.studentAnnotationOverlay[data-tool="' + name + '"]').waitFor()
    await owner.mouse.move(x, 320)
    await owner.mouse.down()
    await owner.mouse.move(x + 110, 370, { steps: 10 })
    await owner.mouse.up()
  }
  const highlight = '.classroom-reader > .tl-container ' + highlighter
  await owner.locator(highlight).first().waitFor()
  await owner.keyboard.press('v')
  await owner.locator('.studentAnnotationOverlay[data-tool="select"]').waitFor()
  const all = modifier + '+a'
  const badge = owner.locator('.bookLayersBadge', { hasText: 'Move 2' })
  await owner.keyboard.press(all)
  await badge.waitFor()
  const handle = hasLean && await rail.elementHandle()
  await owner.keyboard.press('Backspace')
  await owner.locator(highlight).first().waitFor({ state: 'detached' })
  if (handle) assert.ok(await handle.evaluate(el => el.isConnected), 'Delete left the original Lean edge mounted')
  await owner.keyboard.press(modifier + '+z')
  await owner.locator(highlight).first().waitFor()
  for (const copy of [true, false]) {
    await owner.keyboard.press(all)
    await badge.click()
    const result = owner.waitForResponse(r => r.url().endsWith('/annotations/place'))
    if (copy) await owner.locator('.bookLayersOptionCopy:enabled').click()
    else await button(owner, 'Room').click()
    const reply = await result
    assert.equal(reply.status(), 200, await reply.text())
    const { shapes } = reply.request().postDataJSON()
    assert.deepEqual(shapes.map(s => s.type).sort(), ['draw', 'highlight'])
    if (copy) {
      const edge = { ...shapes[1], id: 'shape:paper-lean-handle-' + project }
      assert.equal(await post(owner, '/annotations/place', { shapes: [shapes[0], edge], bindings: [] }), 400)
    }
    const { idMap } = await reply.json()
    for (const shape of shapes) {
      await reader.locator('.studentAnnotationOverlay [data-shape-id="' + idMap[shape.id] + '"]:not(.tl-shape-background)').waitFor()
      await owner.locator('[data-shape-id="' + shape.id + '"]:not(.tl-shape-background)').waitFor({ state: copy ? 'visible' : 'detached' })
    }
    if (hasLean) await rail.waitFor()
  }
  assert.equal((await getRoomRecords('doc-' + doc, 'draw')).length, 3)
  assert.equal((await getRoomRecords('doc-' + doc, 'highlight')).length, 2)
  const sharedHighlights = reader.locator('.studentAnnotationOverlay [data-shape-type="highlight"]')
  assert.equal(await sharedHighlights.evaluateAll(nodes => nodes.filter(el =>
    !el.closest('.tlda-av-sticky') && getComputedStyle(el).visibility === 'visible').length), 2)
  // The writer still has a personal voice note and the first private stroke.
  await writer.bringToFront()
  await writer.keyboard.press(all)
  await writer.locator('.bookLayersBadge', { hasText: 'Move 2' }).click()
  const mixed = writer.waitForResponse(r => r.url().endsWith('/annotations/place'))
  await button(writer, 'Room').click()
  const reply = await mixed
  assert.equal(reply.status(), 200, await reply.text())
  const { shapes } = reply.request().postDataJSON()
  assert.deepEqual(shapes.map(s => s.type).sort(), ['av-sticky', 'draw'])
  const voice = shapes.find(s => s.type === 'av-sticky')
  const voiceId = (await reply.json()).idMap[voice.id]
  const delivered = reader.locator('[data-shape-id="' + voiceId + '"] .tlda-av-sticky')
  await delivered.getByRole('button', { name: 'Play', exact: true }).click()
  await reader.waitForFunction(el => el.querySelector('audio')?.currentTime > 0.1, await delivered.elementHandle())
  assert.equal(await delivered.locator(passage).count(), 0)
  assert.equal(await mine.count(), 0)
  assert.equal((await getRoomRecords('doc-' + doc, 'draw')).length, 4)
  assert.deepEqual(errors, [])
})
