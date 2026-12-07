// Real-app Chromium verification of annotation anchoring across source reflows:
//   1. Margin pen clusters (`draw` in canvas/page margin) move vertically as a unit.
//   2. On-text pen strokes (`draw` over the text column) stay stationary (never
//      blindly shifted vertically on half-line reflows).
//   3. Highlights (`highlight`) never enter temporal clusters; on rebuild they
//      re-anchor onto the exact reflowed/wrapped words (`Range.getClientRects()`
//      on Markdown/HTML, `/resolve-highlight-spans` + word-synctex on LaTeX),
//      and mark `sourceDetached: true` without moving if the text is deleted.
//   4. Sticky notes (`math-note`) follow their anchored source line vertically.
//
// Needs the built app (`dist/`), Playwright Chromium, and `pdflatex`+`dvisvgm`
// for the LaTeX case.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { chromium } from 'playwright'
import { formatHighlight, resolveHighlightMeta } from '../mcp-server/format-annotation.mjs'

const ROOT = join(import.meta.dirname, '..')
const SHOTS_DIR = process.env.TLDA_SHOTS_DIR || '/tmp/tlda-anchoring-shots'

async function freePort() {
  const s = net.createServer()
  await new Promise(r => s.listen(0, '127.0.0.1', r))
  const { port } = s.address()
  await new Promise(r => s.close(r))
  return port
}

async function startServer(dir, cleanups) {
  const port = await freePort()
  const config = join(dir, 'config')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'server.yaml'), '{}\n')
  writeFileSync(join(config, 'daemon.yaml'), [
    'environments:',
    '  default: local',
    '  values:',
    '    local:',
    `      database: http://127.0.0.1:${port}`,
    `      store: http://127.0.0.1:${port}`,
    '      licenseKey: ""',
    '',
  ].join('\n'))
  const serverEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    TLDA_TLS_CERT: join(dir, 'no-tls', 'cert.pem'),
    TLDA_TLS_KEY: join(dir, 'no-tls', 'key.pem'),
    PROJECTS_DIR: join(dir, 'projects'),
    TLDA_FLEET_DB: join(dir, 'fleet.db'),
    TLDA_SOURCE_BINDING_REGISTRY_PATH: join(dir, 'bindings.json'),
    TLDA_DEV_SERVER: '1',
    TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
    TLDA_CONFIG_DIR: config,
    TLDA_ENV: 'local',
    TLDA_FLEET_SERVER: `http://127.0.0.1:${port}`,
    TLDA_SELF_BASE_URL: `http://127.0.0.1:${port}`,
  }
  // This is a server process, not a fleet agent: don't inherit the caller's
  // FLEET_ID into the server's build worker.
  delete serverEnv.FLEET_ID
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: ROOT,
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  cleanups.push(() => new Promise(resolve => {
    if (child.exitCode != null) return resolve()
    child.once('exit', resolve)
    child.kill('SIGTERM')
  }))
  for (const deadline = Date.now() + 90_000; !output.includes('Unified server running');) {
    if (child.exitCode != null || Date.now() > deadline) {
      throw new Error(`server did not start: ${output.slice(-3000)}`)
    }
    await new Promise(r => setTimeout(r, 50))
  }
  return { base: `http://127.0.0.1:${port}`, output: () => output }
}

async function apiJson(base, method, path, body) {
  const resp = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await resp.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON response body; caller inspects text */ }
  return { status: resp.status, text, json }
}

async function waitForBuild(base, name, prevBuiltAt, output) {
  for (const deadline = Date.now() + 180_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 350))) {
    const info = (await apiJson(base, 'GET', `/api/projects/${encodeURIComponent(name)}`)).json
    if (!info) continue
    if (info.buildStatus === 'failed' || info.buildStatus === 'error') {
      throw new Error(`${name} build ${info.buildStatus}: ${output().slice(-3000)}`)
    }
    const stamp = info.lastBuild || info.sourceRevision || ''
    if (info.buildStatus === 'success' && stamp && stamp !== prevBuiltAt) {
      return { stamp, sourceRevision: info.sourceRevision }
    }
  }
  throw new Error(`${name} did not finish building in time: ${output().slice(-3000)}`)
}

async function submitSource(base, name, filePath, content, expectedRevision) {
  const pushed = await apiJson(base, 'POST', `/api/projects/${encodeURIComponent(name)}/source-room/files`, {
    sourceManifest: [filePath],
    expectedRevision,
    files: [{ path: filePath, encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64') }],
    editedBy: 'anchoring-browser-test',
  })
  assert.equal(pushed.status, 202, `submit ${name}/${filePath}: ${pushed.text}`)
  return pushed.json?.sourceRevision ?? pushed.json?.revision ?? null
}

async function dragStroke(page, toolId, startScreen, endScreen, steps = 8) {
  await page.evaluate(id => {
    const ed = window.__tldraw_editor__
    ed.setCurrentTool(id)
  }, toolId)
  await page.mouse.move(startScreen.x, startScreen.y)
  await page.mouse.down()
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    await page.mouse.move(
      startScreen.x + (endScreen.x - startScreen.x) * t,
      startScreen.y + (endScreen.y - startScreen.y) * t,
    )
    await new Promise(r => setTimeout(r, 15))
  }
  await page.mouse.up()
  await page.evaluate(() => { window.__tldraw_editor__?.setCurrentTool('select') })
}

test('real app: Markdown half-line reflow re-anchors highlight, moves margin cluster, keeps on-text ink put, and detaches on deletion', { timeout: 180_000 }, async t => {
  mkdirSync(SHOTS_DIR, { recursive: true })
  const dir = mkdtempSync(join(tmpdir(), 'tlda-anchoring-md-'))
  const cleanups = []
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn()
    rmSync(dir, { recursive: true, force: true })
  })

  const { base, output } = await startServer(dir, cleanups)
  const name = 'md-reflow'
  const created = await apiJson(base, 'POST', '/api/projects', { name, title: 'MD Reflow', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  assert.equal(created.status, 201, created.text)

  const mdV1 = [
    '# Reflow Verification',
    '',
    'Opening paragraph before the main claim.',
    '',
    'We establish the main bound by checking that the exact target phrase holds under every admissible perturbation of the design matrix in our setting.',
    '',
  ].join('\n')
  await submitSource(base, name, 'main.md', mdV1, null)
  const b1 = await waitForBuild(base, name, '', output)

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  cleanups.push(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(20_000)
  page.on('console', msg => {
    if (msg.type() === 'error' || msg.type() === 'warning' || /Anchor|Highlight|Snap|Reload/i.test(msg.text())) {
      console.log('[md-page]', msg.type(), msg.text())
    }
  })
  page.on('pageerror', err => console.log('[md-pageerror]', err.message))

  await page.goto(`${base}/?project=${name}&name=tester`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => {
    const ed = window.__tldraw_editor__
    if (!ed) return false
    const hp = ed.getCurrentPageShapes().find(s => s.type === 'html-page')
    if (!hp) return false
    const iframe = document.querySelector(`[data-shape-id="${hp.id}"] iframe`)
    return !!iframe?.contentDocument?.getElementById('line-5')
  })
  // Wait for spatial-world / initial startup camera pan to settle, then focus the
  // camera squarely on the primary document html-page shape (at x=0) so the page
  // and its right canvas margin sit cleanly in the 1280x900 viewport.
  await page.waitForTimeout(1500)
  await page.evaluate(() => {
    const ed = window.__tldraw_editor__
    const hp = ed.getCurrentPageShapes().find(s => s.type === 'html-page' && !s.meta?.spatialWorldDocument)
    if (hp) {
      ed.setCamera({ x: -(hp.x - 80), y: -(hp.y - 20), z: 1 })
    }
  })
  await page.waitForTimeout(400)

  const measurePhrase = async (needle, occurrenceIndex = 0) => page.evaluate(({ phrase, occIdx }) => {
    const ed = window.__tldraw_editor__
    const hp = ed.getCurrentPageShapes().find(s => s.type === 'html-page' && !s.meta?.spatialWorldDocument)
    // Pick the iframe inside the main canvas (not a HUD copy viewport).
    const candidates = [...document.querySelectorAll(`[data-shape-id="${hp.id}"]:not(.tl-shape-background) iframe`)]
    const iframe = candidates.find(el => !el.closest('[data-viewport-id]')) || candidates[0]
    const doc = iframe.contentDocument
    const ir = iframe.getBoundingClientRect()
    const sx = ir.width / (iframe.clientWidth || ir.width || 1)
    const sy = ir.height / (iframe.clientHeight || ir.height || 1)
    const paragraphs = [...doc.querySelectorAll('[id^="line-"], [data-source-line]')]
    let hit = null
    for (const p of paragraphs) {
      const text = p.textContent || ''
      let idx = -1
      let from = 0
      for (let k = 0; k <= occIdx; k++) {
        idx = text.indexOf(phrase, from)
        if (idx < 0) break
        from = idx + 1
      }
      if (idx < 0) continue
      const walker = doc.createTreeWalker(p, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode()
      let off = 0
      let sn = null, so = 0, en = null, eo = 0
      while (node) {
        const len = (node.textContent || '').length
        if (!sn && idx >= off && idx < off + len) { sn = node; so = idx - off }
        if (!en && idx + phrase.length > off && idx + phrase.length <= off + len) { en = node; eo = idx + phrase.length - off }
        off += len
        node = walker.nextNode()
      }
      const range = doc.createRange()
      range.setStart(sn, so)
      range.setEnd(en, eo)
      const clientRects = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0)
      const pRect = p.getBoundingClientRect()
      hit = {
        lineId: p.id,
        rects: clientRects.map(r => {
          const tl = ed.screenToPage({ x: ir.left + r.left * sx, y: ir.top + r.top * sy })
          const br = ed.screenToPage({ x: ir.left + r.right * sx, y: ir.top + r.bottom * sy })
          return {
            screen: { left: ir.left + r.left * sx, top: ir.top + r.top * sy, right: ir.left + r.right * sx, bottom: ir.top + r.bottom * sy },
            canvas: { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y },
          }
        }),
        pageRightScreen: ir.right,
        pScreen: { left: ir.left + pRect.left * sx, top: ir.top + pRect.top * sy, right: ir.left + pRect.right * sx, bottom: ir.top + pRect.bottom * sy },
      }
      break
    }
    return hit
  }, { phrase: needle, occIdx: occurrenceIndex })

  const before = await measurePhrase('exact target phrase')
  assert.ok(before && before.rects.length >= 1, 'found target phrase in rendered Markdown iframe')
  const r0 = before.rects[0].screen
  assert.ok(r0.left >= 0 && r0.right <= 1280, `target phrase in viewport (${JSON.stringify(r0)})`)

  // 1) Highlight "exact target phrase" (inset slightly so round stroke caps stay inside the phrase)
  await dragStroke(page, 'highlight',
    { x: r0.left + 10, y: (r0.top + r0.bottom) / 2 },
    { x: r0.right - 10, y: (r0.top + r0.bottom) / 2 },
  )
  // Wait for highlight snap to complete
  await page.waitForFunction(() => {
    const hl = window.__tldraw_editor__.getCurrentPageShapes().find(s => s.type === 'highlight')
    return !!(hl?.meta?.sourceLines?.length && hl?.meta?.sourceAnchor?.shapeId)
  })

  // 2) Draw 2 pen strokes in the RIGHT CANVAS MARGIN (margin cluster!)
  const marginX = before.pageRightScreen + 50
  const marginY = (r0.top + r0.bottom) / 2
  await dragStroke(page, 'draw', { x: marginX, y: marginY - 8 }, { x: marginX + 45, y: marginY - 8 })
  await dragStroke(page, 'draw', { x: marginX + 5, y: marginY + 12 }, { x: marginX + 50, y: marginY + 12 })

  // 3) Draw 1 pen stroke DIRECTLY ON THE TEXT COLUMN (underline on text!)
  await dragStroke(page, 'draw',
    { x: before.pScreen.left + 20, y: r0.bottom + 1 },
    { x: before.pScreen.left + 140, y: r0.bottom + 1 },
  )

  await page.waitForFunction(() => {
    const draws = window.__tldraw_editor__.getCurrentPageShapes().filter(s => s.type === 'draw')
    return draws.length === 3 && draws.every(d => d.meta?.sourceAnchor?.anchored === true)
  })

  const snapBefore = await page.evaluate(() => {
    const ed = window.__tldraw_editor__
    const shapes = ed.getCurrentPageShapes()
    const hl = shapes.find(s => s.type === 'highlight')
    const draws = shapes.filter(s => s.type === 'draw').sort((a, b) => (a.meta?.createdAt || 0) - (b.meta?.createdAt || 0))
    const hb = ed.getShapePageBounds(hl.id)
    return {
      hl: { id: hl.id, x: hl.x, y: hl.y, bounds: hb ? { x: hb.x, y: hb.y, w: hb.w, h: hb.h, minX: hb.minX, minY: hb.minY, maxX: hb.maxX, maxY: hb.maxY } : null, meta: hl.meta, segCount: hl.props.segments.length },
      draws: draws.map(d => ({ id: d.id, x: d.x, y: d.y, meta: d.meta })),
    }
  })

  assert.equal(snapBefore.hl.meta.clusterId, undefined, 'highlight has NO clusterId')
  assert.equal(snapBefore.hl.meta.sourceAnchor.line, 5, 'highlight tagged to line 5')
  assert.ok(snapBefore.hl.meta.sourceAnchor.shapeId, 'HTML highlight sourceAnchor carries shapeId')
  assert.equal(snapBefore.draws[0].meta.clusterScope, 'margin', 'first margin stroke is a margin cluster')
  assert.equal(snapBefore.draws[0].meta.sourceAnchor.line, 5, 'margin cluster anchored to line 5 (not hijacked by fleet-hud-anchor)')
  assert.equal(snapBefore.draws[1].meta.clusterId, snapBefore.draws[0].meta.clusterId, 'second margin stroke joins same margin cluster')
  assert.equal(snapBefore.draws[2].meta.clusterId, undefined, 'on-text stroke has NO clusterId')
  assert.equal(snapBefore.draws[2].meta.sourceAnchor.line, 5, 'on-text stroke still has read-only sourceAnchor for MCP')

  await page.screenshot({ path: join(SHOTS_DIR, 'md-before.png') })

  // Edit 1: expand line 3 into a tall paragraph (pushing line 5 vertically down ~80px while
  // keeping it line 5) AND add ~half a line of text before the phrase on line 5 (horizontal
  // reflow + visual line wrap!).
  const mdV2 = [
    '# Reflow Verification',
    '',
    'Opening paragraph before the main claim, now expanded substantially with several extra sentences of discussion and background context so that the rendered paragraph wraps across multiple visual lines and pushes the target paragraph meaningfully further down the page in the browser viewport.',
    '',
    'After adding roughly half a line of new introductory words right here, we establish the main bound by checking that the exact target phrase holds under every admissible perturbation of the design matrix in our setting.',
    '',
  ].join('\n')
  await submitSource(base, name, 'main.md', mdV2, b1.sourceRevision)
  const b2 = await waitForBuild(base, name, b1.stamp, output)

  // Wait for the live viewer to reload and remap BOTH the margin cluster and the highlight!
  const beforeHlX = snapBefore.hl.x
  const beforeDraw0Y = snapBefore.draws[0].y
  await page.waitForFunction(({ prevHlX, prevDraw0Y }) => {
    const shapes = window.__tldraw_editor__.getCurrentPageShapes()
    const hl = shapes.find(s => s.type === 'highlight')
    const draws = shapes.filter(s => s.type === 'draw').sort((a, b) => (a.meta?.createdAt || 0) - (b.meta?.createdAt || 0))
    return !!(hl && draws[0] && Math.abs(hl.x - prevHlX) > 20 && draws[0].y - prevDraw0Y > 30)
  }, { prevHlX: beforeHlX, prevDraw0Y: beforeDraw0Y })
  await page.waitForTimeout(300)

  const taggedPhrase = String(snapBefore.hl.meta.highlightedText || 'exact target phrase').trim()
  const afterReflow = await measurePhrase(taggedPhrase)
  const snapAfter = await page.evaluate(() => {
    const ed = window.__tldraw_editor__
    const shapes = ed.getCurrentPageShapes()
    const hl = shapes.find(s => s.type === 'highlight')
    const draws = shapes.filter(s => s.type === 'draw').sort((a, b) => (a.meta?.createdAt || 0) - (b.meta?.createdAt || 0))
    const hb = ed.getShapePageBounds(hl.id)
    return {
      hl: { id: hl.id, x: hl.x, y: hl.y, bounds: hb ? { x: hb.x, y: hb.y, w: hb.w, h: hb.h, minX: hb.minX, minY: hb.minY, maxX: hb.maxX, maxY: hb.maxY } : null, meta: hl.meta, segCount: hl.props.segments.length },
      draws: draws.map(d => ({ id: d.id, x: d.x, y: d.y, meta: d.meta })),
    }
  })

  await page.screenshot({ path: join(SHOTS_DIR, 'md-after-reflow.png') })

  // Verify margin cluster moved vertically together by the exact paragraph shift.
  const dy0 = snapAfter.draws[0].y - snapBefore.draws[0].y
  const dy1 = snapAfter.draws[1].y - snapBefore.draws[1].y
  const paragraphDy = afterReflow.pScreen.top - before.pScreen.top
  assert.ok(dy0 > 30, `margin cluster moved down with paragraph (dy=${dy0})`)
  assert.ok(Math.abs(dy0 - paragraphDy) <= 6, `margin cluster dy (${dy0}) matches paragraph vertical shift (${paragraphDy})`)
  assert.ok(Math.abs(dy0 - dy1) < 1, `margin cluster members kept exact relative vertical offset (${dy0} vs ${dy1})`)

  // Verify on-text pen stroke did NOT shift vertically!
  assert.equal(snapAfter.draws[2].x, snapBefore.draws[2].x, 'on-text pen stroke X stayed stationary')
  assert.equal(snapAfter.draws[2].y, snapBefore.draws[2].y, 'on-text pen stroke Y stayed stationary')

  // Verify highlight re-anchored accurately to the reflowed phrase in BOTH X and Y!
  const targetMinX = Math.min(...afterReflow.rects.map(r => r.canvas.x))
  const targetMaxX = Math.max(...afterReflow.rects.map(r => r.canvas.x + r.canvas.w))
  const targetMinY = Math.min(...afterReflow.rects.map(r => r.canvas.y))
  const targetMaxY = Math.max(...afterReflow.rects.map(r => r.canvas.y + r.canvas.h))
  assert.equal(snapAfter.hl.segCount, afterReflow.rects.length, 'highlight segment count matches wrapped visual line count')
  assert.ok(Math.abs(snapAfter.hl.x - targetMinX) <= 6, `highlight X (${snapAfter.hl.x}) matches reflowed phrase X (${targetMinX})`)
  assert.ok(snapAfter.hl.y >= targetMinY - 4 && snapAfter.hl.y <= targetMaxY + 4, `highlight Y (${snapAfter.hl.y}) lies on reflowed phrase [${targetMinY}, ${targetMaxY}]`)
  assert.ok(snapAfter.hl.bounds.maxX >= targetMaxX - 12, 'highlight covers reflowed phrase width')
  assert.equal(snapAfter.hl.meta.sourceDetached, false)

  // Edit 2: insert 2 brand-new paragraphs above -> target moves from line 5 to line 9;
  // highlight must still follow it to line 9 and MCP reader must report line 9!
  const mdV3 = [
    '# Reflow Verification',
    '',
    'First brand-new inserted paragraph.',
    '',
    'Second brand-new inserted paragraph.',
    '',
    'Opening paragraph before the main claim.',
    '',
    'After adding roughly half a line of new introductory words right here, we establish the main bound by checking that the exact target phrase holds under every admissible perturbation of the design matrix in our setting.',
    '',
  ].join('\n')
  await submitSource(base, name, 'main.md', mdV3, b2.sourceRevision)
  const b3 = await waitForBuild(base, name, b2.stamp, output)

  await page.waitForFunction(() => {
    const hl = window.__tldraw_editor__.getCurrentPageShapes().find(s => s.type === 'highlight')
    return hl?.meta?.sourceAnchor?.line === 9
  })

  // Verify live server shapes + MCP annotation reader output for the remapped highlight!
  let serverHl = null
  let mcpResolved = null
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 200))) {
    const shapesResp = await apiJson(base, 'GET', `/api/projects/${name}/shapes`)
    if (shapesResp.status !== 200) continue
    const serverShapes = Array.isArray(shapesResp.json) ? shapesResp.json : (shapesResp.json?.shapes || [])
    serverHl = serverShapes.find(s => s.type === 'highlight')
    if (serverHl) {
      mcpResolved = resolveHighlightMeta(serverHl.meta || serverHl)
      if (mcpResolved.sourceLine === 9) break
    }
  }
  assert.ok(serverHl, 'server persisted highlight shape')
  assert.equal(mcpResolved?.sourceLine, 9, 'MCP resolveHighlightMeta reports updated line 9')
  assert.equal(mcpResolved?.sourceFile, 'main.md')
  const formattedMd = formatHighlight({ id: serverHl.id, color: serverHl.props?.color, sortLine: mcpResolved.sourceLine, ...mcpResolved })
  assert.ok(formattedMd.includes('L9') && formattedMd.includes('exact target phrase'), `MCP formatHighlight includes L9 and tagged phrase: ${formattedMd}`)

  const snapBeforeDelete = await page.evaluate(() => {
    const hl = window.__tldraw_editor__.getCurrentPageShapes().find(s => s.type === 'highlight')
    return { x: hl.x, y: hl.y }
  })

  // Edit 3: delete the highlighted phrase -> highlight stays stationary and marks sourceDetached = true!
  const mdV4 = mdV3.replace('exact target phrase', 'completely rewritten statement')
  await submitSource(base, name, 'main.md', mdV4, b3.sourceRevision)
  const b4 = await waitForBuild(base, name, b3.stamp, output)

  await page.waitForFunction(() => {
    const hl = window.__tldraw_editor__.getCurrentPageShapes().find(s => s.type === 'highlight')
    return hl?.meta?.sourceDetached === true
  })

  const snapDetached = await page.evaluate(() => {
    const hl = window.__tldraw_editor__.getCurrentPageShapes().find(s => s.type === 'highlight')
    return { x: hl.x, y: hl.y, sourceDetached: hl.meta?.sourceDetached }
  })
  assert.equal(snapDetached.sourceDetached, true)
  assert.equal(snapDetached.x, snapBeforeDelete.x, 'detached highlight stays at pre-deletion X')
  assert.equal(snapDetached.y, snapBeforeDelete.y, 'detached highlight stays at pre-deletion Y')

  // Repeated-substring acceptance cases:
  //   (1) Select the SECOND "estimate" [44, 52) in "The first estimate is noisy, and the second estimate is biased.",
  //       reflow/wrap the unchanged normalized paragraph, and verify it stays on the second "estimate" (NOT [10, 18)).
  //   (2) Delete the selected second occurrence while the first survives, and verify the highlight stays in place
  //       and marks sourceDetached = true rather than silently moving to the first.
  const repeatPara = 'The first estimate is noisy, and the second estimate is biased.'
  const mdV5 = [
    '# Reflow Verification',
    '',
    'Opening paragraph before the repeated-substring test.',
    '',
    repeatPara,
    '',
  ].join('\n')
  await submitSource(base, name, 'main.md', mdV5, b4.sourceRevision)
  const b5 = await waitForBuild(base, name, b4.stamp, output)
  await page.waitForFunction((target) => {
    const ed = window.__tldraw_editor__
    const hp = ed.getCurrentPageShapes().find(s => s.type === 'html-page' && !s.meta?.spatialWorldDocument)
    const iframe = [...document.querySelectorAll(`[data-shape-id="${hp.id}"]:not(.tl-shape-background) iframe`)]
      .find(el => !el.closest('[data-viewport-id]'))
    return (iframe?.contentDocument?.body?.textContent || '').includes(target)
  }, repeatPara)
  await page.waitForTimeout(300)

  const firstEstBefore = await measurePhrase('estimate', 0)
  const secondEstBefore = await measurePhrase('estimate', 1)
  assert.ok(firstEstBefore && secondEstBefore, 'found both occurrences of "estimate" in rendered Markdown')
  const est2Screen = secondEstBefore.rects[0].screen
  assert.ok(est2Screen.left > firstEstBefore.rects[0].screen.right + 40, 'second estimate sits well to the right of first')

  // Drag highlighter strictly over the SECOND "estimate" [44, 52)
  // (inset by 14px to account for the highlighter stroke's round cap radius so
  // the snapped span covers exactly "estimate" at [44, 52) without bleeding into "d " / " i").
  await dragStroke(page, 'highlight',
    { x: est2Screen.left + 14, y: (est2Screen.top + est2Screen.bottom) / 2 },
    { x: est2Screen.right - 14, y: (est2Screen.top + est2Screen.bottom) / 2 },
  )
  await page.waitForFunction(() => {
    const hls = window.__tldraw_editor__.getCurrentPageShapes().filter(s => s.type === 'highlight')
    return hls.length >= 2 && hls.some(h => h.meta?.sourceLines?.some(sl => sl.content?.includes('second estimate') && sl.hlStart != null))
  })

  const repeatBefore = await page.evaluate(() => {
    const ed = window.__tldraw_editor__
    const hl = ed.getCurrentPageShapes().find(s =>
      s.type === 'highlight' && s.meta?.sourceLines?.some(sl => sl.content?.includes('second estimate')),
    )
    return { id: hl.id, x: hl.x, y: hl.y, meta: hl.meta }
  })
  const repeatSlBefore = repeatBefore.meta.sourceLines[0]
  assert.equal(repeatSlBefore.hlStart, 44, `selected second estimate starts at 44 (got ${repeatSlBefore.hlStart}, slice=${JSON.stringify(repeatSlBefore.content.slice(repeatSlBefore.hlStart, repeatSlBefore.hlEnd))})`)
  assert.equal(repeatSlBefore.hlEnd, 52, `selected second estimate ends at 52 (got ${repeatSlBefore.hlEnd})`)

  // Acceptance Case 1: layout-only reflow with new wrapping on the EXACT unchanged normalized paragraph!
  // Narrowing container width to 250px forces "second estimate" onto a new visual line (new X & Y)
  // while keeping the <p>'s normalized text byte-for-byte identical.
  const mdV6 = [
    '# Reflow Verification',
    '',
    'Opening paragraph before the repeated-substring test.',
    '',
    '<div style="max-width: 250px">',
    '',
    repeatPara,
    '',
    '</div>',
    '',
  ].join('\n')
  await submitSource(base, name, 'main.md', mdV6, b5.sourceRevision)
  const b6 = await waitForBuild(base, name, b5.stamp, output)

  await page.waitForFunction(({ hlId, prevX, prevY }) => {
    const hl = window.__tldraw_editor__.getShape(hlId)
    return !!(hl && (Math.abs(hl.x - prevX) > 20 || Math.abs(hl.y - prevY) > 10))
  }, { hlId: repeatBefore.id, prevX: repeatBefore.x, prevY: repeatBefore.y })
  await page.waitForTimeout(300)

  const firstEstWrapped = await measurePhrase('estimate', 0)
  const secondEstWrapped = await measurePhrase('estimate', 1)
  assert.ok(firstEstWrapped && secondEstWrapped)
  assert.ok(secondEstWrapped.rects[0].canvas.y > firstEstWrapped.rects[0].canvas.y + 10, 'second estimate wrapped onto a lower visual line')

  const repeatAfterWrap = await page.evaluate((hlId) => {
    const hl = window.__tldraw_editor__.getShape(hlId)
    return { id: hl.id, x: hl.x, y: hl.y, meta: hl.meta }
  }, repeatBefore.id)
  await page.screenshot({ path: join(SHOTS_DIR, 'md-repeat-after-wrap.png') })

  const est2WrapBox = secondEstWrapped.rects[0].canvas
  const est1WrapBox = firstEstWrapped.rects[0].canvas
  assert.equal(repeatAfterWrap.meta.sourceLines[0].hlStart, 44, 'kept saved second occurrence start [44, 52) after wrap')
  assert.equal(repeatAfterWrap.meta.sourceLines[0].hlEnd, 52, 'kept saved second occurrence end [44, 52) after wrap')
  assert.equal(repeatAfterWrap.meta.sourceLines[0].ambiguous, undefined, 'positively pinned occurrence is not flagged ambiguous')
  assert.equal(repeatAfterWrap.meta.sourceDetached, false)
  assert.ok(Math.abs(repeatAfterWrap.x - est2WrapBox.x) <= 6, `highlight X (${repeatAfterWrap.x}) matches wrapped SECOND estimate X (${est2WrapBox.x}), not first (${est1WrapBox.x})`)
  assert.ok(
    repeatAfterWrap.y >= est2WrapBox.y - 4 && repeatAfterWrap.y <= est2WrapBox.y + est2WrapBox.h + 4,
    `highlight Y (${repeatAfterWrap.y}) lies on wrapped SECOND estimate [${est2WrapBox.y}, ${est2WrapBox.y + est2WrapBox.h}], not first [${est1WrapBox.y}, ${est1WrapBox.y + est1WrapBox.h}]`,
  )

  // Acceptance Case 2: delete the selected second occurrence while the first "estimate" survives ->
  // highlight MUST stay in place and mark sourceDetached = true instead of jumping to the first!
  const mdV7 = [
    '# Reflow Verification',
    '',
    'Opening paragraph before the repeated-substring test.',
    '',
    '<div style="max-width: 250px">',
    '',
    'The first estimate is noisy.',
    '',
    '</div>',
    '',
  ].join('\n')
  await submitSource(base, name, 'main.md', mdV7, b6.sourceRevision)
  await waitForBuild(base, name, b6.stamp, output)

  await page.waitForFunction((hlId) => {
    const hl = window.__tldraw_editor__.getShape(hlId)
    return hl?.meta?.sourceDetached === true
  }, repeatBefore.id)

  const repeatAfterDelete = await page.evaluate((hlId) => {
    const hl = window.__tldraw_editor__.getShape(hlId)
    return { x: hl.x, y: hl.y, sourceDetached: hl.meta?.sourceDetached }
  }, repeatBefore.id)
  await page.screenshot({ path: join(SHOTS_DIR, 'md-repeat-after-delete.png') })

  assert.equal(repeatAfterDelete.sourceDetached, true, 'deleting second occurrence marks highlight detached')
  assert.equal(repeatAfterDelete.x, repeatAfterWrap.x, 'detached highlight stays at pre-deletion X (does not move to surviving first estimate)')
  assert.equal(repeatAfterDelete.y, repeatAfterWrap.y, 'detached highlight stays at pre-deletion Y (does not move to surviving first estimate)')
})

test('real app: LaTeX half-line reflow re-anchors highlight via word-synctex, moves margin cluster, keeps on-text ink put', { timeout: 180_000 }, async t => {
  mkdirSync(SHOTS_DIR, { recursive: true })
  const dir = mkdtempSync(join(tmpdir(), 'tlda-anchoring-tex-'))
  const cleanups = []
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn()
    rmSync(dir, { recursive: true, force: true })
  })

  const { base, output } = await startServer(dir, cleanups)
  const name = 'tex-reflow'
  const created = await apiJson(base, 'POST', '/api/projects', { name, title: 'TeX Reflow', documentRoots: [{ path: 'main.tex', format: 'svg' }] })
  assert.equal(created.status, 201, created.text)

  const texV1 = [
    '\\documentclass{article}',
    '\\usepackage[margin=1in]{geometry}',
    '\\begin{document}',
    'Opening paragraph before the main claim.',
    '',
    'We establish the main bound by checking that the exact target phrase holds under every admissible perturbation of the design matrix in our setting.',
    '\\end{document}',
    '',
  ].join('\n')
  await submitSource(base, name, 'main.tex', texV1, null)
  const b1 = await waitForBuild(base, name, '', output)

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  cleanups.push(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(20_000)
  page.on('console', msg => {
    if (msg.type() === 'error' || msg.type() === 'warning' || /Anchor|Highlight|Snap|Reload/i.test(msg.text())) {
      console.log('[md-page]', msg.type(), msg.text())
    }
  })
  page.on('pageerror', err => console.log('[md-pageerror]', err.message))

  await page.goto(`${base}/?project=${name}&name=tester`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => {
    const ed = window.__tldraw_editor__
    if (!ed) return false
    const sp = ed.getCurrentPageShapes().find(s => s.type === 'svg-page')
    if (!sp) return false
    const el = document.querySelector(`[data-shape-id="${sp.id}"]:not(.tl-shape-background) .svg-page-content svg text`)
    return !!el
  })
  // Wait for startup camera pan to settle, then focus camera squarely on page 0.
  await page.waitForTimeout(1500)
  await page.evaluate(() => {
    const ed = window.__tldraw_editor__
    const sp = ed.getCurrentPageShapes().find(s => s.type === 'svg-page')
    if (sp) ed.setCamera({ x: -(sp.x - 80), y: -(sp.y - 20), z: 1 })
  })
  await page.waitForTimeout(400)

  // Locate a phrase inside the rendered LaTeX SVG across kerning-split tspans/text elements.
  const locateSvgPhrase = async (phrase) => page.evaluate((needle) => {
    const ed = window.__tldraw_editor__
    const sp = ed.getCurrentPageShapes().find(s => s.type === 'svg-page')
    const candidates = [...document.querySelectorAll(`[data-shape-id="${sp.id}"]:not(.tl-shape-background)`)]
    const pageEl = candidates.find(el => !el.closest('[data-viewport-id]') && el.querySelector('.svg-page-content svg'))
      || candidates.find(el => el.querySelector('.svg-page-content svg'))
    const svg = pageEl.querySelector('.svg-page-content svg')
    const pageRect = pageEl.getBoundingClientRect()
    const chars = []
    for (const textEl of svg.querySelectorAll('text')) {
      if (textEl.closest('defs')) continue
      const ctm = textEl.getScreenCTM()
      if (!ctm) continue
      const str = textEl.textContent || ''
      const n = Math.min(str.length, textEl.getNumberOfChars())
      for (let i = 0; i < n; i++) {
        const ch = str[i]
        if (!ch || /\s/.test(ch)) continue
        let box
        try { box = textEl.getExtentOfChar(i) } catch { continue }
        const p1 = new DOMPoint(box.x, box.y).matrixTransform(ctm)
        const p2 = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(ctm)
        chars.push({
          ch,
          left: Math.min(p1.x, p2.x),
          right: Math.max(p1.x, p2.x),
          top: Math.min(p1.y, p2.y),
          bottom: Math.max(p1.y, p2.y),
          cy: (p1.y + p2.y) / 2,
        })
      }
    }
    chars.sort((a, b) => (Math.abs(a.cy - b.cy) > 6 ? a.cy - b.cy : a.left - b.left))
    const normNeedle = needle.replace(/\s+/g, '')
    const flat = chars.map(c => c.ch).join('')
    const idx = flat.indexOf(normNeedle)
    if (idx < 0) return { found: false, sample: flat.slice(0, 120), charCount: chars.length }
    const slice = chars.slice(idx, idx + normNeedle.length)
    const lineGroups = []
    for (const c of slice) {
      const last = lineGroups[lineGroups.length - 1]
      if (last && Math.abs(last.cy - c.cy) <= 6) {
        last.left = Math.min(last.left, c.left)
        last.right = Math.max(last.right, c.right)
        last.top = Math.min(last.top, c.top)
        last.bottom = Math.max(last.bottom, c.bottom)
      } else {
        lineGroups.push({ left: c.left, right: c.right, top: c.top, bottom: c.bottom, cy: c.cy })
      }
    }
    return {
      found: true,
      pageRightScreen: pageRect.right,
      rects: lineGroups.map(g => {
        const tl = ed.screenToPage({ x: g.left, y: g.top })
        const br = ed.screenToPage({ x: g.right, y: g.bottom })
        return {
          screen: { left: g.left, top: g.top, right: g.right, bottom: g.bottom },
          canvas: { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y },
        }
      }),
    }
  }, phrase)

  const beforeTex = await locateSvgPhrase('exact target phrase')
  const establishTex = await locateSvgPhrase('establish the main')
  assert.ok(beforeTex?.found && beforeTex.rects.length >= 1, `found "exact target phrase" in rendered LaTeX SVG: ${JSON.stringify(beforeTex)}`)
  assert.ok(establishTex?.found && establishTex.rects.length >= 1, `found "establish the main" in rendered LaTeX SVG`)
  const tr0 = beforeTex.rects[0].screen
  const ul0 = establishTex.rects[0].screen

  // 1) Highlight across "exact target phrase"
  await dragStroke(page, 'highlight',
    { x: tr0.left + 2, y: (tr0.top + tr0.bottom) / 2 },
    { x: tr0.right - 2, y: (tr0.top + tr0.bottom) / 2 },
  )
  await page.waitForFunction(() => {
    const hl = window.__tldraw_editor__.getCurrentPageShapes().find(s => s.type === 'highlight')
    return !!(hl?.meta?.sourceLines?.some(l => l.highlighted))
  })
  // Dismiss the transient highlight-feedback source card before drawing in the right margin.
  await page.mouse.click(20, 20)
  await page.waitForFunction(() => !document.querySelector('.hl-source-card'))

  // 2) Draw 2 pen strokes in the RIGHT CANVAS MARGIN (margin cluster!)
  const mX = beforeTex.pageRightScreen + 40
  const mY = (tr0.top + tr0.bottom) / 2
  await dragStroke(page, 'draw', { x: mX, y: mY - 8 }, { x: mX + 40, y: mY - 8 })
  await page.waitForTimeout(150)
  await dragStroke(page, 'draw', { x: mX + 5, y: mY + 12 }, { x: mX + 45, y: mY + 12 })
  await page.waitForTimeout(150)

  // 3) Draw 1 pen stroke DIRECTLY ON THE TEXT COLUMN (under "establish the main")
  await dragStroke(page, 'draw',
    { x: ul0.left, y: ul0.bottom + 2 },
    { x: ul0.right, y: ul0.bottom + 2 },
  )

  await page.waitForFunction(() => {
    const draws = window.__tldraw_editor__.getCurrentPageShapes().filter(s => s.type === 'draw')
    return draws.length === 3 && draws.every(d => d.meta?.sourceAnchor?.anchored === true)
  })

  const snapBefore = await page.evaluate(() => {
    const ed = window.__tldraw_editor__
    const shapes = ed.getCurrentPageShapes()
    const hl = shapes.find(s => s.type === 'highlight')
    const draws = shapes.filter(s => s.type === 'draw').sort((a, b) => (a.meta?.createdAt || 0) - (b.meta?.createdAt || 0))
    const hb = ed.getShapePageBounds(hl.id)
    return {
      hl: { id: hl.id, x: hl.x, y: hl.y, bounds: hb ? { x: hb.x, y: hb.y, w: hb.w, h: hb.h, minX: hb.minX, minY: hb.minY, maxX: hb.maxX, maxY: hb.maxY } : null, meta: hl.meta, segCount: hl.props.segments.length },
      draws: draws.map(d => ({ id: d.id, x: d.x, y: d.y, meta: d.meta })),
    }
  })

  assert.equal(snapBefore.hl.meta.clusterId, undefined, 'LaTeX highlight has NO clusterId')
  assert.equal(snapBefore.draws[0].meta.clusterScope, 'margin', 'LaTeX margin stroke starts margin cluster')
  assert.equal(snapBefore.draws[1].meta.clusterId, snapBefore.draws[0].meta.clusterId, 'second LaTeX margin stroke joins margin cluster')
  assert.equal(snapBefore.draws[2].meta.clusterId, undefined, 'LaTeX on-text pen stroke has NO clusterId')

  await page.screenshot({ path: join(SHOTS_DIR, 'tex-before.png') })

  // Edit 1: insert paragraphs above + half a line of text before "exact target phrase"
  const texV2 = [
    '\\documentclass{article}',
    '\\usepackage[margin=1in]{geometry}',
    '\\begin{document}',
    'First brand-new inserted paragraph that shifts all subsequent content vertically down the page by several lines in the typeset output.',
    '',
    'Second brand-new inserted paragraph adding even more vertical displacement before our target paragraph so the movement is unmistakable.',
    '',
    'Opening paragraph before the main claim.',
    '',
    'After adding roughly half a line of new introductory words right here, we establish the main bound by checking that the exact target phrase holds under every admissible perturbation of the design matrix in our setting.',
    '\\end{document}',
    '',
  ].join('\n')
  await submitSource(base, name, 'main.tex', texV2, b1.sourceRevision)
  await waitForBuild(base, name, b1.stamp, output)

  await page.waitForFunction(() => {
    const hl = window.__tldraw_editor__.getCurrentPageShapes().find(s => s.type === 'highlight')
    return hl?.meta?.sourceAnchor?.line === 10
  })
  await page.waitForTimeout(400)

  const afterTex = await locateSvgPhrase('exact target phrase')
  assert.ok(afterTex?.found && afterTex.rects.length >= 1, `found reflowed phrase in SVG: ${JSON.stringify(afterTex)}`)

  const snapAfter = await page.evaluate(() => {
    const ed = window.__tldraw_editor__
    const shapes = ed.getCurrentPageShapes()
    const hl = shapes.find(s => s.type === 'highlight')
    const draws = shapes.filter(s => s.type === 'draw').sort((a, b) => (a.meta?.createdAt || 0) - (b.meta?.createdAt || 0))
    const hb = ed.getShapePageBounds(hl.id)
    return {
      hl: { id: hl.id, x: hl.x, y: hl.y, bounds: hb ? { x: hb.x, y: hb.y, w: hb.w, h: hb.h, minX: hb.minX, minY: hb.minY, maxX: hb.maxX, maxY: hb.maxY } : null, meta: hl.meta, segCount: hl.props.segments.length },
      draws: draws.map(d => ({ id: d.id, x: d.x, y: d.y, meta: d.meta })),
    }
  })

  await page.screenshot({ path: join(SHOTS_DIR, 'tex-after-reflow.png') })

  // Margin cluster moved vertically together.
  const dy0 = snapAfter.draws[0].y - snapBefore.draws[0].y
  const dy1 = snapAfter.draws[1].y - snapBefore.draws[1].y
  assert.ok(dy0 > 30, `LaTeX margin cluster moved down (dy=${dy0})`)
  assert.ok(Math.abs(dy0 - dy1) < 1, `LaTeX margin cluster kept exact relative vertical offset (${dy0} vs ${dy1})`)

  // On-text pen stroke stayed stationary!
  assert.equal(snapAfter.draws[2].x, snapBefore.draws[2].x, 'LaTeX on-text pen stroke X stayed stationary')
  assert.equal(snapAfter.draws[2].y, snapBefore.draws[2].y, 'LaTeX on-text pen stroke Y stayed stationary')

  // Highlight followed the reflowed phrase in BOTH X and Y!
  const expectMinX = Math.min(...afterTex.rects.map(r => r.canvas.x))
  const expectMinY = Math.min(...afterTex.rects.map(r => r.canvas.y))
  const expectMaxY = Math.max(...afterTex.rects.map(r => r.canvas.y + r.canvas.h))
  assert.ok(Math.abs(snapAfter.hl.x - expectMinX) <= 20, `LaTeX highlight X (${snapAfter.hl.x}) tracked reflowed phrase X (${expectMinX})`)
  assert.ok(snapAfter.hl.y >= expectMinY - 12 && snapAfter.hl.y <= expectMaxY + 12, `LaTeX highlight Y (${snapAfter.hl.y}) lies on reflowed phrase [${expectMinY}, ${expectMaxY}]`)
  assert.equal(snapAfter.hl.meta.sourceDetached, false)

  // Verify live server shapes + MCP annotation reader output for the remapped LaTeX highlight!
  let serverTexHl = null
  let texMcpResolved = null
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 200))) {
    const texShapesResp = await apiJson(base, 'GET', `/api/projects/${name}/shapes`)
    if (texShapesResp.status !== 200) continue
    const serverTexShapes = Array.isArray(texShapesResp.json) ? texShapesResp.json : (texShapesResp.json?.shapes || [])
    serverTexHl = serverTexShapes.find(s => s.type === 'highlight')
    if (serverTexHl) {
      texMcpResolved = resolveHighlightMeta(serverTexHl.meta || serverTexHl)
      if (texMcpResolved.sourceLine === 10) break
    }
  }
  assert.ok(serverTexHl, 'server persisted LaTeX highlight shape')
  assert.equal(texMcpResolved?.sourceLine, 10, 'MCP resolveHighlightMeta reports updated LaTeX line 10')
  const formattedTex = formatHighlight({ id: serverTexHl.id, color: serverTexHl.props?.color, sortLine: texMcpResolved.sourceLine, ...texMcpResolved })
  assert.ok(formattedTex.includes('L10') && formattedTex.includes('main.tex') && formattedTex.includes('⟦') && formattedTex.includes('exact'), `MCP formatHighlight includes L10, file, and bracketed LaTeX span: ${formattedTex}`)
})
