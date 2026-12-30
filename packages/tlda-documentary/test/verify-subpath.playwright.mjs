/**
 * QTM Playwright end-to-end verification for Explorable TLDA Documentary.
 *
 * Compiles the strictly synthetic vignette fixture into a clean temp bundle,
 * serves it under a non-root arbitrary subpath (`/talks/learning-to-look/`),
 * and verifies all 6 required capabilities across Chromium (laptop) and
 * WebKit (iPad touch):
 *   1. Arbitrary subpath load + 0 external requests + 0 404s + 0 pageErrors
 *   2. Guided playback, pauseBefore reveal gate, free scrub, side-path detour, exact return
 *   3. Deliberate build/render lag (saved v2 vs visible v1 at t=55s; visible v2 at t=72s)
 *   4. Explicit archival unknown viewer & camera states at t=100s
 *   5. Readable transcript deep links across lag boundary + direct URL load/reload
 *   6. Keyboard & touch (iPad WebKit) interaction + bundle privacy audit
 *
 * Run on QTM (`dsci-gpu`) where Playwright browsers live:
 *   node packages/tlda-documentary/test/verify-subpath.playwright.mjs --out /tmp/doc-verify
 */

import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { auditStaticBundle, buildDocumentary } from '../src/compiler.mjs'
import { startStaticSubpathServer } from '../bin/tlda-documentary.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURE_MANIFEST = resolve(__dirname, '..', 'fixtures', 'synthetic-vignette', 'manifest.json')
const SUBPATH = '/talks/learning-to-look/'

function parseArg(name, fallback) {
  const idx = process.argv.indexOf(name)
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback
}

async function loadPlaywright() {
  const pwRoot = parseArg('--playwright', null)
  if (pwRoot) {
    const entry = join(resolve(pwRoot), 'node_modules', 'playwright', 'index.mjs')
    const cjs = join(resolve(pwRoot), 'node_modules', 'playwright', 'index.js')
    try {
      return await import(pathToFileURL(entry).href)
    } catch {
      return await import(pathToFileURL(cjs).href)
    }
  }
  return await import('playwright')
}

async function runBrowserSuite({ browserName, launcher, viewport, hasTouch, baseUrl, outDir }) {
  const browser = await launcher.launch({ headless: true })
  const context = await browser.newContext({ viewport, hasTouch, isMobile: false })
  const page = await context.newPage()

  const pageErrors = []
  const consoleErrors = []
  const failedRequests = []
  const externalRequests = []

  const allowedOrigin = new URL(baseUrl).origin
  page.on('pageerror', err => pageErrors.push(String(err?.message || err)))
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('request', req => {
    const u = req.url()
    if (u.startsWith('data:') || u.startsWith('blob:')) return
    if (!u.startsWith(allowedOrigin)) externalRequests.push(u)
  })
  page.on('response', res => {
    if (res.status() >= 400) failedRequests.push({ status: res.status(), url: res.url() })
  })

  const checks = {}
  try {
    // 1. Load under arbitrary non-root subpath & confirm hidden chrome stays genuinely hidden on frame 1
    await page.goto(baseUrl, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="conversation-list"] .doc-msg')
    const katexCount = await page.locator('.katex').count()
    const v1ImgLoaded = await page.evaluate(() => {
      const img = document.querySelector('[data-testid="visible-build-body"] img')
      return Boolean(img && img.complete && img.naturalWidth > 0)
    })
    const frame1HiddenOk = await page.evaluate(() => {
      const hiddenIds = ['pause-gate', 'build-lag-banner', 'btn-return-guided', 'scrubber-anchor']
      return hiddenIds.every(id => {
        const el = document.getElementById(id)
        return el && getComputedStyle(el).display === 'none'
      })
    })
    // Confirm programmatic / keyboard click on a cue dot jumps cleanly and updates URL hash
    await page.locator('[data-cue-dot="render-catches-up"]').click()
    await page.waitForTimeout(200)
    const afterCueDotClick = await page.evaluate(() => ({
      tSec: window.__tldaDocumentary.getState().tSec,
      hash: window.location.hash,
    }))
    await page.locator('[data-testid="return-guided"]').click()
    await page.waitForTimeout(200)
    checks.subpathLoad = {
      ok:
        katexCount > 0 &&
        v1ImgLoaded &&
        frame1HiddenOk &&
        afterCueDotClick.tSec === 72 &&
        afterCueDotClick.hash.includes('render-catches-up') &&
        failedRequests.length === 0 &&
        externalRequests.length === 0,
      katexCount,
      v1ImgLoaded,
      frame1HiddenOk,
      afterCueDotClick,
      url: page.url(),
    }

    // 2. Step forward into pauseBefore gate (t=44s) -> must pause BEFORE revealing syn-m3!
    await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(250)
    const pauseGateVisible = await page.locator('[data-testid="pause-gate"]').isVisible()
    const pivotHiddenBeforeReveal = await page.evaluate(() => {
      return !document.querySelector('[data-msg-id="syn-m3"]')
    })
    // Reveal & continue via button/tap
    if (hasTouch) await page.locator('[data-testid="pause-continue"]').tap()
    else await page.locator('[data-testid="pause-continue"]').click()
    await page.waitForTimeout(250)
    const pivotVisibleAfterReveal = await page.evaluate(() => Boolean(document.querySelector('[data-msg-id="syn-m3"]')))
    checks.pauseBeforeGate = {
      ok: pauseGateVisible && pivotHiddenBeforeReveal && pivotVisibleAfterReveal,
      pauseGateVisible,
      pivotHiddenBeforeReveal,
      pivotVisibleAfterReveal,
    }

    // 3. Deliberate build/render lag check: t=55s shows saved v2 + visible v1 + lag banner; t=72s catches up to v2!
    await page.evaluate(() => window.__tldaDocumentary.seek(55))
    await page.waitForTimeout(250)
    const atLag = await page.evaluate(() => ({
      lagBannerVisible: !document.querySelector('[data-testid="build-lag-banner"]')?.hidden,
      lagText: document.querySelector('[data-testid="build-lag-banner"]')?.textContent?.trim() || '',
      visibleBuildLabel: document.querySelector('[data-testid="visible-build-label"]')?.textContent?.trim() || '',
      savedSourceLabel: document.querySelector('[data-testid="saved-source-label"]')?.textContent?.trim() || '',
      imgSrc: document.querySelector('[data-testid="visible-build-body"] img')?.getAttribute('src') || '',
    }))
    await page.screenshot({ path: join(outDir, `${browserName}-lag-t55.png`) })

    // Jump forward across lag boundary using the banner's jump button
    const jumpBtn = page.locator('[data-jump-render]').first()
    if (hasTouch) await jumpBtn.tap()
    else await jumpBtn.click()
    await page.waitForTimeout(300)
    const afterRender = await page.evaluate(() => ({
      lagBannerHidden: Boolean(document.querySelector('[data-testid="build-lag-banner"]')?.hidden),
      visibleBuildLabel: document.querySelector('[data-testid="visible-build-label"]')?.textContent?.trim() || '',
      imgSrc: document.querySelector('[data-testid="visible-build-body"] img')?.getAttribute('src') || '',
      imgLoaded: Boolean(document.querySelector('[data-testid="visible-build-body"] img')?.complete),
    }))
    checks.buildRenderLag = {
      ok:
        atLag.lagBannerVisible &&
        atLag.visibleBuildLabel.includes('v1') &&
        atLag.savedSourceLabel.includes('v2') &&
        atLag.imgSrc.includes('step-diagram-v1.svg') &&
        afterRender.lagBannerHidden &&
        afterRender.visibleBuildLabel.includes('v2') &&
        afterRender.imgSrc.includes('step-diagram-v2.svg') &&
        afterRender.imgLoaded,
      atLag,
      afterRender,
    }

    // 4. Side-path detour + EXACT RETURN to guided moment & view
    await page.evaluate(() => window.__tldaDocumentary.returnToGuided())
    await page.waitForTimeout(200)
    const anchorBefore = await page.evaluate(() => {
      const st = window.__tldaDocumentary.getState()
      return { tSec: st.tSec, cueId: st.resolved.cue?.id, focusPane: st.focusPane }
    })
    const sideBtn = page.locator('[data-open-side="detour-martingale-step"]').first()
    if (hasTouch) await sideBtn.tap()
    else await sideBtn.click()
    await page.waitForTimeout(250)
    const sideOpen = await page.locator('[data-testid="sidepath-drawer"]').isVisible()
    await page.screenshot({ path: join(outDir, `${browserName}-sidepath.png`) })
    // Return via hotkey R on desktop or tap Return button on touch
    if (hasTouch) await page.locator('[data-testid="sidepath-return"]').tap()
    else await page.keyboard.press('r')
    await page.waitForTimeout(250)
    const afterReturn = await page.evaluate(() => {
      const st = window.__tldaDocumentary.getState()
      return {
        tSec: st.tSec,
        cueId: st.resolved.cue?.id,
        focusPane: st.focusPane,
        sideOpen: !document.querySelector('[data-testid="sidepath-drawer"]')?.hidden,
        offGuidedTrack: st.offGuidedTrack,
      }
    })
    checks.sidePathExactReturn = {
      ok:
        sideOpen &&
        !afterReturn.sideOpen &&
        !afterReturn.offGuidedTrack &&
        Math.abs(afterReturn.tSec - anchorBefore.tSec) < 0.01 &&
        afterReturn.cueId === anchorBefore.cueId &&
        afterReturn.focusPane === anchorBefore.focusPane,
      anchorBefore,
      afterReturn,
    }

    // 5. Explicit unknown viewer & camera state at t=100s
    await page.evaluate(() => window.__tldaDocumentary.seek(100))
    await page.waitForTimeout(250)
    const unknownState = await page.evaluate(() => ({
      unknownCardVisible: Boolean(document.querySelector('[data-testid="unknown-build-card"]')),
      unknownText: document.querySelector('[data-testid="unknown-build-card"]')?.textContent?.trim() || '',
      cameraText: document.querySelector('[data-testid="camera-status"]')?.textContent?.trim() || '',
    }))
    await page.screenshot({ path: join(outDir, `${browserName}-unknown-t100.png`) })
    checks.explicitUnknowns = {
      ok:
        unknownState.unknownCardVisible &&
        /No rendered page snapshot/i.test(unknownState.unknownText) &&
        /unrecorded/i.test(unknownState.cameraText),
      unknownState,
    }

    // 6. Readable transcript jump across lag boundary + direct deep-link reload preservation
    if (hasTouch) await page.locator('#btn-transcript').tap()
    else await page.keyboard.press('t')
    await page.waitForTimeout(250)
    const transcriptVisible = await page.locator('[data-testid="transcript-drawer"]').isVisible()
    const lagSaveLink = page.locator('[data-tr-jump-t="50"]').first()
    if (hasTouch) await lagSaveLink.tap()
    else await lagSaveLink.click()
    await page.waitForTimeout(300)
    const afterTrJump = await page.evaluate(() => ({
      hash: window.location.hash,
      lagBannerVisible: !document.querySelector('[data-testid="build-lag-banner"]')?.hidden,
      visibleBuildLabel: document.querySelector('[data-testid="visible-build-label"]')?.textContent?.trim() || '',
      savedSourceLabel: document.querySelector('[data-testid="saved-source-label"]')?.textContent?.trim() || '',
    }))

    // Hard reload direct deep link (#m=pause-before-martingale&t=55)
    const deepUrl = `${baseUrl}#m=pause-before-martingale&t=55`
    await page.goto(deepUrl, { waitUntil: 'networkidle' })
    await page.waitForSelector('[data-testid="build-lag-banner"]')
    await page.waitForTimeout(300)
    const afterReload = await page.evaluate(() => ({
      tSec: window.__tldaDocumentary.getState().tSec,
      lagBannerVisible: !document.querySelector('[data-testid="build-lag-banner"]')?.hidden,
      visibleBuildLabel: document.querySelector('[data-testid="visible-build-label"]')?.textContent?.trim() || '',
      savedSourceLabel: document.querySelector('[data-testid="saved-source-label"]')?.textContent?.trim() || '',
    }))
    checks.transcriptAndDeepLinkReload = {
      ok:
        transcriptVisible &&
        afterTrJump.lagBannerVisible &&
        afterTrJump.visibleBuildLabel.includes('v1') &&
        afterTrJump.savedSourceLabel.includes('v2') &&
        afterReload.tSec === 55 &&
        afterReload.lagBannerVisible &&
        afterReload.visibleBuildLabel.includes('v1') &&
        afterReload.savedSourceLabel.includes('v2'),
      afterTrJump,
      afterReload,
    }
  } finally {
    await browser.close()
  }

  const allOk =
    pageErrors.length === 0 &&
    consoleErrors.length === 0 &&
    failedRequests.length === 0 &&
    externalRequests.length === 0 &&
    Object.values(checks).every(c => c.ok)

  return {
    browser: browserName,
    viewport,
    hasTouch,
    ok: allOk,
    pageErrors,
    consoleErrors,
    failedRequests,
    externalRequests,
    checks,
  }
}

async function main() {
  const pw = await loadPlaywright()
  const chromium = pw.chromium || pw.default?.chromium
  const webkit = pw.webkit || pw.default?.webkit
  const outDir = resolve(parseArg('--out', join(tmpdir(), `tlda-documentary-qtm-${Date.now()}`)))
  const givenBundle = parseArg('--bundle', null)
  const bundleDir = givenBundle ? resolve(givenBundle) : join(outDir, 'bundle')
  mkdirSync(outDir, { recursive: true })

  if (!givenBundle) {
    const buildRes = buildDocumentary({
      manifestPath: FIXTURE_MANIFEST,
      outDir: bundleDir,
    })
    assert.equal(buildRes.ok, true)
  }
  const auditRes = auditStaticBundle(bundleDir)
  assert.equal(auditRes.ok, true)

  const srv = await startStaticSubpathServer({
    bundleDir,
    subpath: SUBPATH,
    port: 0,
    host: '127.0.0.1',
  })

  const results = []
  try {
    results.push(await runBrowserSuite({
      browserName: 'chromium-laptop',
      launcher: chromium,
      viewport: { width: 1440, height: 900 },
      hasTouch: false,
      baseUrl: srv.url,
      outDir,
    }))
    results.push(await runBrowserSuite({
      browserName: 'webkit-ipad',
      launcher: webkit,
      viewport: { width: 1024, height: 768 },
      hasTouch: true,
      baseUrl: srv.url,
      outDir,
    }))
  } finally {
    await new Promise(resolveClose => srv.server.close(resolveClose))
    if (!givenBundle) rmSync(bundleDir, { recursive: true, force: true })
  }

  const report = {
    subpath: SUBPATH,
    audit: auditRes,
    ok: auditRes.ok && results.every(r => r.ok),
    results,
  }
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) process.exit(1)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
