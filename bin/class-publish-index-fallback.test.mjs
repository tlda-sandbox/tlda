import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { promisify } from 'node:util'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { resolveClassPublishWorktrees } from './class-publish-spec.mjs'

const BIN_DIR = dirname(fileURLToPath(import.meta.url))
const CLASS_PUBLISH = join(BIN_DIR, 'class-publish')
const CLASS_PUBLISH_SPEC = join(BIN_DIR, 'class-publish-spec.mjs')
const CLASS_PUBLISH_NOTICES = join(BIN_DIR, 'class-publish-notices.mjs')

const GENERATE_INDEX_PY = `#!/usr/bin/env python3
import json, sys
from pathlib import Path
args = sys.argv[1:]
index_path = Path(args[-1])
sources = json.load(sys.stdin) if '--source-files-stdin' in args else {}
docs = ['index.qmd'] + sorted(p for p in sources if p != 'index.qmd' and sources[p] is not None)
print(json.dumps({
  'version': 1,
  'documents': docs,
  'decks': [],
  'outputs': [{'source': p, 'file': p.replace('.qmd', '.html')} for p in docs],
  'indexText': sources.get('index.qmd', index_path.read_text()),
  'sourceDependencies': docs,
}))
`

const PUBLISH_ITEM_SH = `# Test course publisher library
class_publish() {
  COURSE=$1; REMOTE=$2; SPEC_HELPER=$3; shift 3
  echo "TEST_CLASS_PUBLISH course=$COURSE remote=$REMOTE spec=$SPEC_HELPER args=$*"
  INDEX_ARG=
  while [ $# -gt 0 ]; do
    case $1 in
      --index) INDEX_ARG=$2; shift 2 ;;
      *) shift ;;
    esac
  done
  node "$SPEC_HELPER" "$INDEX_ARG" >/dev/null
}
`

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
}

function makeCourseRepo(root, { slug = 'course', chapter = 'chapter-one' } = {}) {
  const course = join(root, slug)
  mkdirSync(join(course, 'bin'), { recursive: true })
  mkdirSync(join(course, 'chapters'), { recursive: true })
  writeFileSync(join(course, '_quarto.yml'), [
    'project:',
    '  type: tlda',
    'book:',
    '  chapters:',
    '    - index.qmd',
    `    - chapters/${chapter}.qmd`,
    '    - chapters/chapter-completed.qmd',
    '',
  ].join('\n'))
  writeFileSync(join(course, 'index.qmd'), '---\ntitle: Course Index\n---\n\nIndex on main.\n')
  writeFileSync(join(course, `chapters/${chapter}.qmd`), `---\ntitle: ${chapter}\nready: true\n---\n\nMain body.\n`)
  writeFileSync(join(course, 'chapters/chapter-completed.qmd'), '---\ntitle: Completed\nready: true\n---\n\nCompleted on main.\n')
  writeFileSync(join(course, 'bin/generate-index.py'), GENERATE_INDEX_PY, { mode: 0o755 })
  writeFileSync(join(course, 'bin/publish-item.sh'), PUBLISH_ITEM_SH, { mode: 0o755 })
  git(course, 'init', '--quiet', '-b', 'main')
  git(course, 'add', '.')
  git(course, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'init')
  const chapterWt = join(course, `_projects/${chapter}`)
  git(course, 'worktree', 'add', '--quiet', '-b', `tlda/${chapter}`, chapterWt)
  return { course: realpathSync(course), chapterWt: realpathSync(chapterWt) }
}

function makeEnv(t, { bindings, boundIndexPath = null, store = 'http://127.0.0.1:1' }) {
  const scratch = mkdtempSync(join(tmpdir(), 'class-publish-fallback-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const configDir = join(scratch, 'config')
  const tools = join(scratch, 'tools')
  mkdirSync(configDir, { recursive: true })
  mkdirSync(tools, { recursive: true })
  writeFileSync(join(configDir, 'daemon.yaml'), `machineId: test\nenvironments:\n  default: testenv\n  values:\n    testenv:\n      database: http://127.0.0.1:1\n      store: ${store}\n      licenseKey: ""\n`)
  writeFileSync(join(configDir, 'source-bindings.testenv.json'), JSON.stringify(bindings, null, 2))
  const tldaStub = boundIndexPath
    ? `#!/bin/sh\n[ "$*" = "book path index" ] || exit 1\nprintf "%s\\n" ${JSON.stringify(boundIndexPath)}\n`
    : '#!/bin/sh\necho "No bound project matches \\"index\\"." >&2\nexit 1\n'
  writeFileSync(join(tools, 'tlda'), tldaStub, { mode: 0o755 })
  return {
    scratch,
    configDir,
    env: {
      ...process.env,
      HOME: scratch,
      TLDA_CONFIG_DIR: configDir,
      TLDA_ENV: 'testenv',
      PATH: `${tools}:${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  }
}

test('class-publish warns on a failed preview before a dry run and still runs when status is unavailable', async t => {
  const base = mkdtempSync(join(tmpdir(), 'cp-notice-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { chapterWt } = makeCourseRepo(base)
  const failure = { failedAt: '2026-01-02T05:00:00.000Z', deliveredAt: '2026-01-02T04:00:00.000Z', code: 'ENOSPC' }
  let calls = 0
  const server = createServer((req, res) => {
    assert.equal(req.url, '/api/runtime-status/preview')
    assert.equal(req.headers.authorization, 'Bearer test-reader')
    calls++
    res.writeHead(calls === 1 ? 200 : 404).end(JSON.stringify({ failure }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const { env } = makeEnv(t, { store: 'http://127.0.0.1:' + server.address().port,
    bindings: { 'chapter-one': { sourceDir: chapterWt, documentRoots: ['chapters/chapter-one.qmd'] } } })
  env.TLDA_TOKEN_READ = 'test-reader'
  const dry = () => promisify(execFile)('sh', [CLASS_PUBLISH, 'review', '--dry-run'], { env, cwd: base })
  const first = await dry()
  assert.match(first.stdout, /Class preview may be out of date.*05:00:00\.000Z \(ENOSPC\).*04:00:00\.000Z.*manual refresh\.[\s\S]*TEST_CLASS_PUBLISH/)
  const second = await dry()
  assert.doesNotMatch(second.stdout, /Class preview may be out of date/)
  assert.match(second.stdout, /TEST_CLASS_PUBLISH/)
  assert.equal(calls, 2)
})

test('a missing main points back to the primary course checkout from the index, refresh and preparation', t => {
  const base = mkdtempSync(join(tmpdir(), 'cp-primary-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { course, chapterWt } = makeCourseRepo(base)
  const index = join(course, '_projects/index')
  git(course, 'worktree', 'add', '--quiet', '-b', 'tlda/index', index)
  git(course, 'switch', '--quiet', '-c', 'tlda/book')
  const { env } = makeEnv(t, { bindings: { chapter: { sourceDir: chapterWt } } })
  for (const args of [['--resolve-worktrees', '--bound-index', index], ['--resolve-worktrees', '--refresh', 'chapter'], [index]]) {
    const run = spawnSync(process.execPath, [CLASS_PUBLISH_SPEC, ...args], { env, encoding: 'utf8' })
    assert.notEqual(run.status, 0)
    assert.ok(run.stderr.includes(`git -C ${course} checkout main`), run.stderr)
    assert.doesNotMatch(run.stderr, /worktree add/)
  }
})

test('bound index keeps existing _projects/index behavior and refuses course main while index is bound', t => {
  const base = mkdtempSync(join(tmpdir(), 'cp-bound-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { course, chapterWt } = makeCourseRepo(base)
  const indexWt = join(course, '_projects/index')
  git(course, 'worktree', 'add', '--quiet', '-b', 'tlda/index', indexWt)
  const indexReal = realpathSync(indexWt)

  const bindings = {
    index: { sourceDir: indexReal, documentRoots: ['index.qmd'] },
    'chapter-one': { sourceDir: chapterWt, documentRoots: ['chapters/chapter-one.qmd'] },
  }
  const { env } = makeEnv(t, { bindings, boundIndexPath: indexReal })

  const resolved = resolveClassPublishWorktrees({ boundIndexPath: indexReal })
  assert.deepEqual(resolved, { indexDir: indexReal, courseDir: course, source: 'bound-index' })

  for (const args of [
    ['review', '--dry-run'],
    ['review', '--stage-only'],
    ['review', '--refresh', 'chapter-one', '--dry-run'],
    ['review', '--refresh-app-links', '--dry-run'],
  ]) {
    const run = spawnSync('sh', [CLASS_PUBLISH, ...args], { env, encoding: 'utf8' })
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stdout}\n${run.stderr}`)
    assert.match(run.stdout, new RegExp(`course=${course.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    assert.match(run.stdout, new RegExp(`--index ${indexReal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  }

  // While index IS bound, preparing against course main must still be refused.
  const wrongRoot = spawnSync(process.execPath, [CLASS_PUBLISH_SPEC, course], { env, encoding: 'utf8' })
  assert.notEqual(wrongRoot.status, 0)
  assert.match(wrongRoot.stderr, /Index binding changed before preparation/)
})

test('completed/unbound index falls back cleanly to course main across --dry-run, --stage-only, --refresh, --refresh-app-links, spec, and notices', t => {
  const base = mkdtempSync(join(tmpdir(), 'cp-unbound-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { course, chapterWt } = makeCourseRepo(base)
  // Edit bound chapter-one so we prove liveCourseSources still reads bound items from their checkout and index/completed from main.
  writeFileSync(join(chapterWt, 'chapters/chapter-one.qmd'), '---\ntitle: chapter-one\nready: true\n---\n\nEdited in bound checkout.\n')

  const bindings = {
    'chapter-one': { sourceDir: chapterWt, documentRoots: ['chapters/chapter-one.qmd'] },
  }
  const { env } = makeEnv(t, { bindings, boundIndexPath: null })

  for (const args of [
    ['review', '--dry-run'],
    ['review', '--stage-only'],
    ['review', '--refresh', 'chapter-one', '--dry-run'],
    ['review', '--refresh-app-links', '--dry-run'],
  ]) {
    const run = spawnSync('sh', [CLASS_PUBLISH, ...args], { env, encoding: 'utf8', cwd: base })
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stdout}\n${run.stderr}`)
    assert.match(run.stdout, new RegExp(`course=${course.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    assert.match(run.stdout, new RegExp(`--index ${course.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    assert.doesNotMatch(run.stdout, /publisher notices unavailable/)
  }

  const specRun = spawnSync(process.execPath, [CLASS_PUBLISH_SPEC, course], { env, encoding: 'utf8' })
  assert.equal(specRun.status, 0, specRun.stderr)
  const spec = JSON.parse(specRun.stdout)
  assert.equal(spec.sourcePaths['index.qmd'], join(course, 'index.qmd'))
  assert.equal(spec.sourcePaths['chapters/chapter-one.qmd'], join(chapterWt, 'chapters/chapter-one.qmd'))
  assert.equal(spec.sourcePaths['chapters/chapter-completed.qmd'], join(course, 'chapters/chapter-completed.qmd'))

  const noticesRun = spawnSync(process.execPath, [CLASS_PUBLISH_NOTICES, course], { env, encoding: 'utf8' })
  assert.equal(noticesRun.status, 0, noticesRun.stderr)
  assert.doesNotMatch(noticesRun.stdout, /publisher notices unavailable/)

  // When index is unbound, preparing against a non-main worktree is refused.
  const wrongWorktree = spawnSync(process.execPath, [CLASS_PUBLISH_SPEC, chapterWt], { env, encoding: 'utf8' })
  assert.notEqual(wrongWorktree.status, 0)
  assert.match(wrongWorktree.stderr, /Index is unbound, so preparation requires course main worktree/)
})

test('when every course item (including index) is completed, running from course main resolves cleanly', t => {
  const base = mkdtempSync(join(tmpdir(), 'cp-all-done-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { course, chapterWt } = makeCourseRepo(base)
  git(course, 'worktree', 'remove', '--force', chapterWt)

  const { env } = makeEnv(t, { bindings: {}, boundIndexPath: null })
  const run = spawnSync('sh', [CLASS_PUBLISH, 'review', '--dry-run'], { env, encoding: 'utf8', cwd: course })
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
  assert.match(run.stdout, new RegExp(`--index ${course.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
})

test('unbound index fails closed when ambiguous, absent, or when a broken index binding still exists', t => {
  const base = mkdtempSync(join(tmpdir(), 'cp-fail-closed-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const courseA = makeCourseRepo(base, { slug: 'course-a', chapter: 'chap-a' })
  const courseB = makeCourseRepo(base, { slug: 'course-b', chapter: 'chap-b' })

  // 1. Ambiguous: two different course repos have bound items.
  const ambigEnv = makeEnv(t, {
    bindings: {
      'chap-a': { sourceDir: courseA.chapterWt, documentRoots: ['chapters/chap-a.qmd'] },
      'chap-b': { sourceDir: courseB.chapterWt, documentRoots: ['chapters/chap-b.qmd'] },
    },
    boundIndexPath: null,
  }).env
  const ambig = spawnSync('sh', [CLASS_PUBLISH, 'review', '--dry-run'], { env: ambigEnv, encoding: 'utf8', cwd: base })
  assert.notEqual(ambig.status, 0)
  assert.match(ambig.stderr, /multiple course main worktrees/)
  // Passing --refresh disambiguates cleanly to course A.
  const disambig = spawnSync('sh', [CLASS_PUBLISH, 'review', '--refresh', 'chap-a', '--dry-run'], { env: ambigEnv, encoding: 'utf8', cwd: base })
  assert.equal(disambig.status, 0, `${disambig.stdout}\n${disambig.stderr}`)
  assert.match(disambig.stdout, new RegExp(`--index ${courseA.course.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))

  // 2. Absent: no bindings and cwd is outside any course repo.
  const emptyEnv = makeEnv(t, { bindings: {}, boundIndexPath: null }).env
  const absent = spawnSync('sh', [CLASS_PUBLISH, 'review', '--dry-run'], { env: emptyEnv, encoding: 'utf8', cwd: base })
  assert.notEqual(absent.status, 0)
  assert.match(absent.stderr, /index is unbound and no bound course project/)

  // 3. Broken index binding still registered: must refuse, never silently fall back to main.
  const brokenEnv = makeEnv(t, {
    bindings: {
      index: { sourceDir: join(courseA.course, '_projects/missing-index'), documentRoots: ['index.qmd'] },
      'chap-a': { sourceDir: courseA.chapterWt, documentRoots: ['chapters/chap-a.qmd'] },
    },
    boundIndexPath: null,
  }).env
  const broken = spawnSync('sh', [CLASS_PUBLISH, 'review', '--dry-run'], { env: brokenEnv, encoding: 'utf8', cwd: base })
  assert.notEqual(broken.status, 0)
  assert.match(broken.stderr, /bound index project exists/)
})
