// Row 3: Build-cache (>1 day), old-render, and old-release expiry —
// unconditionally preserving lecture recording page images.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { closeProjectStore, createProject, initProjectStore, projectDir, updateProject } from './project-store.mjs'
import { collectRecordingProtectedShadowDirs, pruneProjectShadowCache } from './recording-protected-renders.mjs'
import { expireReleases, planReleaseExpiry } from './release-expiry.mjs'
import { buildShadowPage, pruneShadowCache } from './shadow-repo.mjs'

const RECLAIM_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'reclaim-build-caches.mjs')
const DAY_MS = 86_400_000
const HAS_TEX_TOOLS = !['latexmk', 'dvisvgm'].some(tool => spawnSync(tool, ['--version']).status !== 0)

function touchAge(path, ageMs, now = Date.now()) {
  const at = new Date(now - ageMs)
  utimesSync(path, at, at)
}

function touchTreeAge(dir, ageMs, now = Date.now()) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (lstatSync(full).isSymbolicLink()) continue
    if (entry.isDirectory()) touchTreeAge(full, ageMs, now)
    else touchAge(full, ageMs, now)
  }
  touchAge(dir, ageMs, now)
}

function makeRecording(doc, versionHash, { strokeVersionHash = null, compareHash7 = null } = {}) {
  const store = {
    'shape:doc-version--sentinel': {
      id: 'shape:doc-version--sentinel',
      typeName: 'shape',
      type: 'doc-version',
      props: { commitHash: versionHash },
    },
    'shape:page-0': {
      id: 'shape:page-0',
      typeName: 'shape',
      type: 'svg-page',
      props: { pageIndex: 0 },
    },
  }
  const events = [{ t: 0, kind: 'base', snapshot: { document: { store } } }]
  if (strokeVersionHash) {
    events.push({
      t: 1000,
      kind: 'stroke',
      put: [
        {
          id: 'shape:doc-version--sentinel',
          typeName: 'shape',
          type: 'doc-version',
          props: { commitHash: strokeVersionHash },
        },
      ],
      remove: [],
    })
  }
  if (compareHash7) {
    events.push({
      t: 2000,
      kind: 'stroke',
      put: [
        {
          id: 'shape:compare-0',
          typeName: 'shape',
          type: 'svg-page',
          props: { pageIndex: 0, compareHash7 },
        },
      ],
      remove: [],
    })
  }
  return { id: 'rec-1', doc, duration_ms: 5000, baseSnapshot: { document: { store } }, events }
}

test('build caches older than 1 day expire by default while fresh (<1 day) caches stay', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-row3-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const execRoot = join(root, 'executor-cache')
  const projRoot = join(root, 'projects')
  mkdirSync(execRoot, { recursive: true })
  mkdirSync(projRoot, { recursive: true })

  const now = Date.now()
  for (const name of ['stale-paper', 'fresh-paper']) {
    mkdirSync(join(projRoot, name, 'build-cache'), { recursive: true })
    mkdirSync(join(projRoot, name, '.biber-par-cache'), { recursive: true })
    mkdirSync(join(projRoot, name, 'output'), { recursive: true })
    writeFileSync(join(projRoot, name, 'project.json'), JSON.stringify({ name }))
    writeFileSync(join(projRoot, name, 'build-cache', 'main.aux'), '\\relax\n')
    writeFileSync(join(projRoot, name, '.biber-par-cache', 'biber.bin'), 'cache')
    writeFileSync(join(projRoot, name, 'output', 'main-page-1.svg'), '<svg>live</svg>')

    mkdirSync(join(execRoot, name, 'build-cache'), { recursive: true })
    writeFileSync(join(execRoot, name, '.executor-seed.json'), '{"version":1}')
    writeFileSync(join(execRoot, name, 'build-cache', 'main.aux'), '\\relax\n')
  }

  // Age stale-paper caches past 1 day (36 hours); keep fresh-paper at 6 hours.
  for (const dir of [
    join(projRoot, 'stale-paper', 'build-cache'),
    join(projRoot, 'stale-paper', '.biber-par-cache'),
    join(execRoot, 'stale-paper'),
  ]) {
    touchAge(join(dir, dir.includes('.biber') ? 'biber.bin' : dir.includes('executor-cache') ? '.executor-seed.json' : 'main.aux'), 36 * 3600_000, now)
    if (dir.includes('executor-cache')) {
      touchAge(join(dir, 'build-cache', 'main.aux'), 36 * 3600_000, now)
      touchAge(join(dir, 'build-cache'), 36 * 3600_000, now)
    }
    touchAge(dir, 36 * 3600_000, now)
  }

  const run = spawnSync(process.execPath, [
    RECLAIM_SCRIPT,
    '--executor-cache', execRoot,
    '--projects', projRoot,
    '--apply',
    '--list',
  ], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr || run.stdout)

  // Stale (>1 day) build caches expired; live output untouched.
  assert.equal(existsSync(join(execRoot, 'stale-paper')), false, 'stale executor workspace expired')
  assert.equal(existsSync(join(projRoot, 'stale-paper', 'build-cache')), false, 'stale project build-cache expired')
  assert.equal(existsSync(join(projRoot, 'stale-paper', '.biber-par-cache')), false, 'stale .biber-par-cache expired')
  assert.equal(existsSync(join(projRoot, 'stale-paper', 'output', 'main-page-1.svg')), true, 'live output is never touched')

  // Fresh (<1 day) build caches preserved.
  assert.equal(existsSync(join(execRoot, 'fresh-paper')), true, 'fresh executor workspace preserved')
  assert.equal(existsSync(join(projRoot, 'fresh-paper', 'build-cache')), true, 'fresh project build-cache preserved')
  assert.equal(existsSync(join(projRoot, 'fresh-paper', '.biber-par-cache')), true, 'fresh .biber-par-cache preserved')
})

test('recording-referenced page images (direct, event stroke, compareHash7, and forward symlink targets) are strictly preserved', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-row3-rec-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectPath = join(root, 'lecture-deck')
  const histDir = join(projectPath, 'history')
  const recDir = join(projectPath, 'recordings')
  mkdirSync(histDir, { recursive: true })
  mkdirSync(recDir, { recursive: true })
  writeFileSync(join(projectPath, 'project.json'), JSON.stringify({ name: 'lecture-deck' }))

  const now = Date.now()
  const dirs = {
    recordedBase: 'shadow-1111111',
    symlinkTarget: 'shadow-2222222',
    recordedStroke: 'shadow-3333333',
    recordedCompare: 'shadow-4444444',
    unreferencedOld: 'shadow-5555555',
    newest: 'shadow-6666666',
  }
  for (const [key, name] of Object.entries(dirs)) {
    const dir = join(histDir, name)
    mkdirSync(dir, { recursive: true })
    if (key !== 'recordedBase') {
      writeFileSync(join(dir, 'deck-page-1.svg'), `<svg>${name}${'x'.repeat(2048)}</svg>`)
    }
    touchAge(dir, key === 'newest' ? 1000 : 30 * DAY_MS, now)
    if (key !== 'recordedBase') touchAge(join(dir, 'deck-page-1.svg'), key === 'newest' ? 1000 : 30 * DAY_MS, now)
  }
  // Forward dedup symlink: recordedBase -> ../shadow-2222222/deck-page-1.svg
  symlinkSync(join('..', dirs.symlinkTarget, 'deck-page-1.svg'), join(histDir, dirs.recordedBase, 'deck-page-1.svg'))
  touchAge(join(histDir, dirs.recordedBase), 30 * DAY_MS, now)

  writeFileSync(
    join(recDir, 'rec-1.json'),
    JSON.stringify(makeRecording('lecture-deck', '1111111abcdef', {
      strokeVersionHash: '3333333abcdef',
      compareHash7: '4444444',
    })),
  )

  const protectedInfo = collectRecordingProtectedShadowDirs(projectPath)
  assert.equal(protectedInfo.protectAll, false)
  assert.deepEqual(
    [...protectedInfo.protectedDirs].sort(),
    ['shadow-1111111', 'shadow-2222222', 'shadow-3333333', 'shadow-4444444'],
  )

  // Both age expiry AND tight size cap must preserve all 4 protected dirs + newest, removing ONLY unreferencedOld.
  const outcome = pruneProjectShadowCache(projectPath, {
    maxBytes: 100,
    maxAgeMs: 7 * DAY_MS,
    now,
    apply: true,
  })
  assert.deepEqual(outcome.removed.map(entry => entry.name), ['shadow-5555555'])
  for (const kept of ['shadow-1111111', 'shadow-2222222', 'shadow-3333333', 'shadow-4444444', 'shadow-6666666']) {
    assert.equal(existsSync(join(histDir, kept)), true, `${kept} must survive pruning`)
  }
  assert.equal(existsSync(join(histDir, 'shadow-5555555')), false, 'unreferenced old render expires')
  // Recording's symlinked SVG still resolves and reads cleanly.
  assert.match(readFileSync(join(histDir, dirs.recordedBase, 'deck-page-1.svg'), 'utf8'), /shadow-2222222/)
})

test('unreadable recording metadata fails closed and preserves every shadow render', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-row3-corrupt-rec-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectPath = join(root, 'corrupt-rec-proj')
  mkdirSync(join(projectPath, 'history', 'shadow-aaaaaaa'), { recursive: true })
  mkdirSync(join(projectPath, 'history', 'shadow-bbbbbbb'), { recursive: true })
  mkdirSync(join(projectPath, 'recordings'), { recursive: true })
  writeFileSync(join(projectPath, 'history', 'shadow-aaaaaaa', 'main-page-1.svg'), '<svg>a</svg>')
  writeFileSync(join(projectPath, 'history', 'shadow-bbbbbbb', 'main-page-1.svg'), '<svg>b</svg>')
  writeFileSync(join(projectPath, 'recordings', 'broken.json'), '{not valid json')

  const outcome = pruneProjectShadowCache(projectPath, { maxBytes: 1, maxAgeMs: 0, apply: true })
  assert.equal(outcome.protectAll, true)
  assert.deepEqual(outcome.removed, [])
  assert.equal(existsSync(join(projectPath, 'history', 'shadow-aaaaaaa')), true)
  assert.equal(existsSync(join(projectPath, 'history', 'shadow-bbbbbbb')), true)
})

test('expired unreferenced shadow render rebuilds cleanly on demand while recording-referenced render stays cached', { skip: !HAS_TEX_TOOLS && 'no latexmk or dvisvgm' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-row3-rebuild-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await initProjectStore(dir)
  t.after(closeProjectStore)

  const name = 'rebuild-check'
  createProject({ name, title: name, documentRoots: ['main.tex'] })
  await updateProject(name, { targets: [{ mainFile: 'main.tex', texBase: 'main' }] })
  const repo = join(projectDir(name), 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'test@example.invalid')

  const tex = body => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`
  const hashes = []
  for (const label of ['RecordedFirstVersion', 'ExpiredMiddleVersion', 'NewestVersion']) {
    writeFileSync(join(repo, 'main.tex'), tex(label))
    git('add', '-A')
    git('commit', '-qm', label)
    hashes.push(git('rev-parse', 'HEAD').slice(0, 7))
  }

  // Build all three historical renders.
  const firstSvgBefore = readFileSync(await buildShadowPage(name, hashes[0], 1, 'main'), 'utf8')
  const middleSvgBefore = readFileSync(await buildShadowPage(name, hashes[1], 1, 'main'), 'utf8')
  await buildShadowPage(name, hashes[2], 1, 'main')
  assert.ok(firstSvgBefore.includes('<svg'))
  assert.ok(middleSvgBefore.includes('<svg'))

  // Protect hashes[0] via a lecture recording; age hashes[0] and hashes[1] past 14 days.
  const recDir = join(projectDir(name), 'recordings')
  mkdirSync(recDir, { recursive: true })
  writeFileSync(join(recDir, 'lec-1.json'), JSON.stringify(makeRecording(name, hashes[0])))
  const now = Date.now()
  for (const h of [hashes[0], hashes[1]]) {
    touchTreeAge(join(projectDir(name), 'history', `shadow-${h}`), 14 * DAY_MS, now)
  }

  const pruned = pruneShadowCache(name, { maxAgeMs: 7 * DAY_MS, now, apply: true })
  assert.deepEqual(pruned.removed.map(entry => entry.name), [`shadow-${hashes[1]}`])
  assert.equal(existsSync(join(projectDir(name), 'history', `shadow-${hashes[0]}`, 'main-page-1.svg')), true, 'recorded page image preserved')
  assert.equal(existsSync(join(projectDir(name), 'history', `shadow-${hashes[1]}`)), false, 'unreferenced old render removed')

  // Asking for the expired render rebuilds it cleanly on demand from shadow-repo.
  const rebuiltPath = await buildShadowPage(name, hashes[1], 1, 'main')
  assert.equal(existsSync(rebuiltPath), true)
  const rebuiltSvg = readFileSync(rebuiltPath, 'utf8')
  assert.ok(rebuiltSvg.includes('<svg'), 'rebuilt render produces a valid SVG page')
})

test('release expiry keeps active current, live-process-referenced releases, and bounded rollback releases', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-row3-releases-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const releasesDir = join(root, 'testing-releases')
  const currentLink = join(root, 'testing-current')
  mkdirSync(releasesDir, { recursive: true })

  const now = Date.now()
  const names = ['rel-oldest', 'rel-in-use', 'rel-old-2', 'rel-rollback-2', 'rel-rollback-1', 'rel-current']
  names.forEach((name, idx) => {
    const dir = join(releasesDir, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'marker.txt'), name)
    // Newer index -> newer mtime.
    touchAge(dir, (names.length - idx) * 3600_000, now)
  })
  symlinkSync(join(releasesDir, 'rel-current'), currentLink)

  const psSnapshot = [
    `  101 /opt/homebrew/bin/node ${join(releasesDir, 'rel-in-use')}/mcp-server/index.mjs`,
    `  102 /opt/homebrew/bin/node ${join(releasesDir, 'rel-current')}/bin/fleet-daemon.mjs`,
  ].join('\n')

  const dryPlan = await planReleaseExpiry({ releasesDir, currentLink, keepRollback: 2, psSnapshot })
  assert.deepEqual(dryPlan.removable.map(r => r.name).sort(), ['rel-old-2', 'rel-oldest'])
  assert.equal(dryPlan.kept.some(r => r.name === 'rel-current' && r.why.includes('active')), true)
  assert.equal(dryPlan.kept.some(r => r.name === 'rel-in-use' && r.why.includes('101')), true)

  const applied = await expireReleases({ releasesDir, currentLink, keepRollback: 2, psSnapshot, apply: true })
  assert.deepEqual(applied.removed.map(r => r.name).sort(), ['rel-old-2', 'rel-oldest'])
  assert.deepEqual(applied.failed, [])
  for (const survivor of ['rel-current', 'rel-rollback-1', 'rel-rollback-2', 'rel-in-use']) {
    assert.equal(existsSync(join(releasesDir, survivor)), true, `${survivor} must survive release expiry`)
  }
  for (const expired of ['rel-oldest', 'rel-old-2']) {
    assert.equal(existsSync(join(releasesDir, expired)), false, `${expired} must be removed`)
  }

  // Missing currentLink fails closed instead of pruning blindly.
  await assert.rejects(() => planReleaseExpiry({ releasesDir, currentLink: join(root, 'missing-link'), psSnapshot }), /refusing release expiry/)
})
