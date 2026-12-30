import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { validateAndNormalizeManifest } from '../src/schema.mjs'
import {
  buildTranscriptEntries,
  collectBuildLagIntervals,
  decodeMomentLocation,
  encodeMomentHash,
  findPauseGate,
  resolveStateAt,
} from '../src/timeline.mjs'
import { auditStaticBundle, buildDocumentary } from '../src/compiler.mjs'
import { startStaticSubpathServer } from '../bin/tlda-documentary.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURE_DIR = resolve(__dirname, '..', 'fixtures', 'synthetic-vignette')
const FIXTURE_MANIFEST = join(FIXTURE_DIR, 'manifest.json')

function loadFixture() {
  return JSON.parse(readFileSync(FIXTURE_MANIFEST, 'utf8'))
}

test('schema validates synthetic vignette and strips unallowlisted extra fields', () => {
  const raw = loadFixture()
  raw.extraAuthorScratchpad = 'should-be-dropped-from-export'
  raw.cues[0].evidenceRef = 'private-ev-001'
  raw.conversation[0].internalNote = 'never-export-this'

  const res = validateAndNormalizeManifest(raw)
  assert.equal(res.ok, true, `unexpected errors: ${res.errors.join('; ')}`)
  assert.equal('extraAuthorScratchpad' in res.manifest, false)
  assert.equal('evidenceRef' in res.manifest.cues[0], false)
  assert.equal('internalNote' in res.manifest.conversation[0], false)
  assert.deepEqual(res.assetPaths.sort(), ['assets/step-diagram-v1.svg', 'assets/step-diagram-v2.svg'])
})

test('schema rejects forbidden raw logs, private paths, tailnet hosts, and missing unknownReason', () => {
  const cases = [
    raw => { raw.rawLogs = [{ text: 'leak' }] },
    raw => { raw.evidenceKey = { a: 1 } },
    raw => { raw.disclaimer = 'See /Users/alice/private/paper.tex' },
    raw => { raw.conversation[0].text = 'Check https://tlda.example.ts.net/?project=secret' },
    raw => { raw.builds[0].assetSrc = '../outside.svg' },
    raw => { raw.builds[2].unknownReason = null },
    raw => { raw.cameras.find(c => c.status === 'unknown').unknownReason = '' },
    raw => { raw.sidePaths[0].externalLink = 'http://localhost:5176/secret' },
  ]
  for (const mutate of cases) {
    const raw = loadFixture()
    mutate(raw)
    const res = validateAndNormalizeManifest(raw)
    assert.equal(res.ok, false, 'expected manifest validation failure for privacy/schema violation')
  }
})

test('timeline resolves deliberate build/render lag, omitted interval, pauseBefore gate, and explicit unknowns', () => {
  const { manifest } = validateAndNormalizeManifest(loadFixture())

  // At t=0: v1 saved, v1 visible, no lag
  const s0 = resolveStateAt(manifest, 0)
  assert.equal(s0.savedSource.id, 'rev-v1')
  assert.equal(s0.visibleBuild.id, 'build-v1')
  assert.equal(s0.buildLag, null)
  assert.equal(s0.isOmission, false)

  // At t=40: inside omitted interval (36..44)
  const sGap = resolveStateAt(manifest, 40)
  assert.equal(sGap.isOmission, true)
  assert.equal(sGap.segment.omittedDurationLabel, '42 min omitted')

  // Pause gate before t=44 cue
  const gate = findPauseGate(manifest, 38, 45)
  assert.equal(gate?.id, 'pause-before-martingale')
  assert.equal(findPauseGate(manifest, 38, 45, new Set(['pause-before-martingale'])), null)

  // At t=55: v2 saved at 50, viewer still displays v1 until 72 -> active build lag!
  const sLag = resolveStateAt(manifest, 55)
  assert.equal(sLag.savedSource.id, 'rev-v2')
  assert.equal(sLag.visibleBuild.id, 'build-v1')
  assert.equal(sLag.buildLag?.active, true)
  assert.equal(sLag.buildLag?.rendersAtSec, 72)

  // At t=72: render completes -> v2 visible, lag clears, camera reflects v2
  const sRendered = resolveStateAt(manifest, 72)
  assert.equal(sRendered.savedSource.id, 'rev-v2')
  assert.equal(sRendered.visibleBuild.id, 'build-v2')
  assert.equal(sRendered.buildLag, null)
  assert.equal(sRendered.camera.id, 'cam-v2')
  assert.doesNotMatch(sRendered.camera.regionLabel, /v1/i)

  // At t=100: explicit archival unknowns preserved honestly
  const sUnknown = resolveStateAt(manifest, 100)
  assert.equal(sUnknown.visibleBuild.status, 'unknown')
  assert.match(sUnknown.visibleBuild.unknownReason, /No rendered page snapshot/i)
  assert.equal(sUnknown.camera.status, 'unknown')
  assert.match(sUnknown.camera.unknownReason, /not recorded/i)

  // Scene following the last conversation message without a fresh message uses the cue's later timestamp
  const laterSceneManifest = structuredClone(manifest)
  laterSceneManifest.conversation = laterSceneManifest.conversation.filter(m => m.tSec < 96)
  const sAfterLastMsg = resolveStateAt(laterSceneManifest, 110)
  assert.equal(sAfterLastMsg.cue.id, 'unrecorded-viewer')
  assert.equal(sAfterLastMsg.historicalLabel, '11:30:00 UTC')

  // Later page-view snapshots of an already-rendered revision do NOT produce a false build-lag interval
  const multiViewManifest = structuredClone(manifest)
  multiViewManifest.builds.push({
    id: 'build-v1-p2',
    visibleAtSec: 20,
    visibleHistoricalIso: '2026-01-10T10:03:00Z',
    sourceRevisionId: 'rev-v1',
    manuscript: 'synthetic-note',
    revisionLabel: 'Rendered build v1 · p2',
    pageLabel: 'Page 2',
    status: 'rendered',
    unknownReason: null,
    title: 'Page 2 of v1',
    bodyMarkdown: null,
    formulas: [],
    assetSrc: null,
    caption: null,
    annotations: [],
  })
  multiViewManifest.builds.sort((a, b) => a.visibleAtSec - b.visibleAtSec)
  const multiLags = collectBuildLagIntervals(multiViewManifest)
  assert.deepEqual(multiLags.map(l => l.sourceRevisionId), ['rev-v2'])

  const lags = collectBuildLagIntervals(manifest)
  assert.equal(lags.length, 1)
  assert.equal(lags[0].startSec, 50)
  assert.equal(lags[0].endSec, 72)

  const transcript = buildTranscriptEntries(manifest)
  assert.ok(transcript.some(e => e.kind === 'omission'))
  assert.ok(transcript.some(e => e.kind === 'lag-save' && e.tSec === 50))
  assert.ok(transcript.some(e => e.kind === 'lag-render' && e.tSec === 72))
})

test('moment hash deep-links round-trip cue, sub-moment timestamp across lag, side path, and pane', () => {
  const { manifest } = validateAndNormalizeManifest(loadFixture())
  const hash = encodeMomentHash({
    cueId: 'pause-before-martingale',
    tSec: 55,
    sidePathId: 'detour-martingale-step',
    focusPane: 'paper',
  })
  const decoded = decodeMomentLocation(manifest, { hash })
  assert.equal(decoded.hasExplicitTarget, true)
  assert.equal(decoded.cueId, 'pause-before-martingale')
  assert.equal(decoded.tSec, 55)
  assert.equal(decoded.sidePathId, 'detour-martingale-step')
  assert.equal(decoded.focusPane, 'paper')
})

test('compiler emits self-contained subpath-safe static bundle excluding sibling private files', async () => {
  const work = mkdtempSync(join(tmpdir(), 'tlda-doc-test-'))
  try {
    const srcDir = join(work, 'src')
    const outDir = join(work, 'dist')
    cpSync(FIXTURE_DIR, srcDir, { recursive: true })
    // Place private sibling files that MUST NOT enter the compiled static bundle
    writeFileSync(join(srcDir, 'evidence-key.md'), '# PRIVATE LOCATORS #12345 /Users/secret/path', 'utf8')
    writeFileSync(join(srcDir, 'pins.json'), JSON.stringify({ secret: true }), 'utf8')

    const built = buildDocumentary({
      manifestPath: join(srcDir, 'manifest.json'),
      outDir,
    })
    assert.equal(built.ok, true)
    assert.equal(built.audit.ok, true)
    assert.equal(built.assetCount, 2)
    assert.equal(existsSync(join(outDir, 'evidence-key.md')), false)
    assert.equal(existsSync(join(outDir, 'pins.json')), false)
    assert.equal(existsSync(join(outDir, 'vendor', 'katex', 'katex.min.js')), true)
    assert.equal(existsSync(join(outDir, 'assets', 'step-diagram-v1.svg')), true)

    // Verify serving from arbitrary non-root subpath
    const srv = await startStaticSubpathServer({
      bundleDir: outDir,
      subpath: '/talks/learning-to-look/',
      port: 0,
    })
    try {
      const root404 = await fetch(`http://${srv.host}:${srv.port}/index.html`)
      assert.equal(root404.status, 404, 'must not serve outside configured subpath')

      const htmlRes = await fetch(srv.url)
      assert.equal(htmlRes.status, 200)
      const html = await htmlRes.text()
      assert.match(html, /href="\.\/vendor\/katex\/katex\.min\.css"/)
      assert.match(html, /src="\.\/runtime\/player\.mjs"/)

      const dataRes = await fetch(`${srv.url}data/documentary.json`)
      assert.equal(dataRes.status, 200)
      const data = await dataRes.json()
      assert.equal(data.id, 'synthetic-ridge-vignette')

      const svgRes = await fetch(`${srv.url}assets/step-diagram-v1.svg`)
      assert.equal(svgRes.status, 200)
    } finally {
      await new Promise(resolveClose => srv.server.close(resolveClose))
    }

    // Negative test: audit catches leaked private file if injected into dist
    writeFileSync(join(outDir, 'evidence-key.json'), '{"leak": true}', 'utf8')
    const failedAudit = auditStaticBundle(outDir)
    assert.equal(failedAudit.ok, false)
    assert.ok(failedAudit.findings.some(f => /evidence-key/i.test(f)))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
